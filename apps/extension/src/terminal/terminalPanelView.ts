import * as crypto from "node:crypto";
import { TextDecoder } from "node:util";
import * as vscode from "vscode";
import type {
  AcpChatHostSurface,
  AcpChatTabController,
  AcpWebviewTabRequest
} from "../acp/acpChatSurface";
import {
  ACP_WEBVIEW_SCRIPT_ORDER,
  acpWebviewAssetUris,
  acpWebviewResourceRoots
} from "../acp/acpWebviewAssets";
import { ACP_CHAT_MARKUP } from "../acp/acpChatMarkup";
import { loadCatalogSettings } from "../catalog/config";
import type { HcAttachStream } from "../herdr/hcClient";
import type { HerdrSessionTracker } from "../herdr/herdrSessionTracker";
import { t } from "../i18n";
import {
  onDidInputHerdrTerminalEmitter,
  refreshHerdrWindowState,
  registerHerdrWindowStateProvider
} from "./herdrWindowEvents";
import {
  BracketedPasteTracker,
  classifyHerdrTabSnapshot,
  formatLocalAutoExitCommand,
  formatTerminalPaste,
  HERDR_EXIT_CHECK_TIMEOUT_MS,
  type KittyMediaRewriteState,
  OutputBatcher,
  resolveHerdrMissingSnapshotClose,
  resolveHerdrRemoteCloseAction,
  resolveLocalTerminalFonts,
  rewriteKittyFileMediaToDirect
} from "./herdrTerminalHost";
import { type LocalPtyProcess, spawnLocalPty } from "./localPty";
import { resolveTerminalProjectGroup } from "./terminalProjectGroup";
import {
  collectClaimedHerdrSessionKeys,
  extractHerdrTitleLookupKey,
  parseLocalTerminalSessionRef,
  resolveHerdrTerminalSessionRef,
  type TerminalSessionRef
} from "./terminalSessionRef";
import type { HcTerminal } from "../herdr/types";
import {
  onDidChangeWebviewTerminalConfig,
  readWebviewTerminalConfig,
  type WebviewTerminalConfig
} from "./webviewTerminalConfig";

export const TERMINAL_PANEL_VIEW_ID = "agentResume.terminalPanelView";
export const HERDR_WEBVIEW_VIEW_TYPE = "agentResume.herdrTerminal";
export const TERMINAL_FOCUSED_CONTEXT = "agentResume.terminalFocused";

const focusedTerminalHosts = new Set<MultiTabWebviewTerminalHost>();
let terminalFocusedContextPublished: boolean | undefined;

function publishTerminalHostFocus(host: MultiTabWebviewTerminalHost, focused: boolean): void {
  if (focused) {
    focusedTerminalHosts.add(host);
  } else {
    focusedTerminalHosts.delete(host);
  }
  const anyFocused = focusedTerminalHosts.size > 0;
  if (terminalFocusedContextPublished === anyFocused) {
    return;
  }
  terminalFocusedContextPublished = anyFocused;
  void vscode.commands.executeCommand("setContext", TERMINAL_FOCUSED_CONTEXT, anyFocused);
}

export interface OpenLocalWebviewTerminalOptions {
  key: string;
  title: string;
  cwd?: string;
  command?: string;
  initialText?: string;
  provider?: string;
  projectPath?: string;
  onFallbackToNative: () => void;
}

export type TransferredTerminalLocation = "panel" | "editorBeside";

export interface TransferredLocalTab {
  kind: "local";
  key: string;
  title: string;
  cwd?: string;
  command?: string;
  initialText?: string;
  provider?: string;
  projectPath?: string;
  projectKey: string;
  active: boolean;
}

export interface TransferredHerdrTab {
  kind: "herdr";
  address: string;
  title: string;
  projectKey: string;
  active: boolean;
}

export type TransferredTerminalTab = TransferredLocalTab | TransferredHerdrTab;

export interface OpenLocalTerminalBehavior {
  activate?: boolean;
  revealSurface?: boolean;
  preserveFocus?: boolean;
}

export interface LocalWebviewNoteTarget {
  id: string;
  label: string;
  provider: string;
  projectPath: string;
  insertText(text: string): Promise<boolean>;
}

interface PersistedEditorState {
  herdrTabs?: Array<{ address: string; title: string }>;
  activeTabId?: string | null;
  // Legacy single-tab state shape
  address?: string;
  title?: string;
}

type ConnectionState = "connecting" | "connected" | "detached";

interface IncomingPanelMessage {
  type: string;
  tabId?: string;
  __acpViewId?: string;
  data?: string;
  cols?: number;
  rows?: number;
  focused?: boolean;
  reason?: string;
}

interface BasePanelSession {
  tabId: string;
  title: string;
  shortTitle: string;
  connectionState: ConnectionState;
  seq: number;
  dims: { cols: number; rows: number };
  projectKey: string;
  projectLabel: string;
  projectPath: string;
  projectSourcePath: string;
  projectLoaded: boolean;
  projectSeq: number;
  canPreview: boolean;
  batcher?: OutputBatcher;
  kittyState?: KittyMediaRewriteState;
  bracketedPaste: BracketedPasteTracker;
  onFallbackToNative: () => void;
}

interface HerdrPanelSession extends BasePanelSession {
  kind: "herdr";
  address: string;
  tracker: HerdrSessionTracker;
  stream?: HcAttachStream;
  decoder?: TextDecoder;
  pendingPrefill: string[];
  prefillTimer?: ReturnType<typeof setTimeout>;
  waitingForDaemon: boolean;
  seenLive: boolean;
  verifyingExit: boolean;
  previewRef?: TerminalSessionRef;
  previewLookupKey?: string;
  previewSeq: number;
}

interface LocalPanelSession extends BasePanelSession {
  kind: "local";
  options: OpenLocalWebviewTerminalOptions;
  pty?: LocalPtyProcess;
  commandTimer?: ReturnType<typeof setTimeout>;
  initialTextTimer?: ReturnType<typeof setTimeout>;
  hibernated: boolean;
  replayBuffer: string;
}

interface AcpPanelSession extends BasePanelSession {
  kind: "acp";
  chatId: string;
  acpProjectPath: string;
  pinned?: boolean;
  variant?: "long-chat";
  acpCreate: (surface: AcpChatHostSurface) => AcpChatTabController;
  acpSurface: AcpWebviewTabSurface;
  controller?: AcpChatTabController;
}

const MAX_LOCAL_REPLAY_CHARS = 128 * 1024;

function appendReplayBuffer(current: string, chunk: string): string {
  if (!chunk) {
    return current;
  }
  const combined = current + chunk;
  return combined.length > MAX_LOCAL_REPLAY_CHARS
    ? combined.slice(-MAX_LOCAL_REPLAY_CHARS)
    : combined;
}

type PanelSession = HerdrPanelSession | LocalPanelSession | AcpPanelSession;

class AcpWebviewTabSurface implements AcpChatHostSurface {
  readonly kind = "webviewTab" as const;
  private webviewRef: vscode.Webview | undefined;
  private ready = false;
  private readonly messageListeners = new Set<(message: unknown) => void>();
  private readonly activeListeners = new Set<(active: boolean) => void>();
  private readonly disposeListeners = new Set<() => void>();

  constructor(
    readonly tabId: string,
    private readonly host: {
      getWebview(): vscode.Webview | undefined;
      isActive(): boolean;
      postMessage(payload: unknown): Thenable<boolean>;
      reveal(): void;
      setTitle(title: string): void;
    }
  ) {}

  get surface(): AcpWebviewTabSurface {
    return this;
  }

  get webview(): vscode.Webview {
    const current = this.host.getWebview() ?? this.webviewRef;
    if (!current) {
      throw new Error("ACP webview tab is not attached to a webview yet.");
    }
    this.webviewRef = current;
    return current;
  }

  get active(): boolean {
    return this.host.isActive();
  }

  get viewColumn(): vscode.ViewColumn | undefined {
    return undefined;
  }

  setWebview(webview: vscode.Webview): void {
    this.webviewRef = webview;
  }

  hasWebview(): boolean {
    return Boolean(this.host.getWebview() ?? this.webviewRef);
  }

  markReady(): void {
    this.ready = true;
  }

  clearReady(): void {
    this.ready = false;
  }

  isReady(): boolean {
    return this.ready;
  }

  dispatchMessage(message: unknown): void {
    for (const listener of this.messageListeners) {
      listener(message);
    }
  }

  emitActive(active: boolean): void {
    for (const listener of this.activeListeners) {
      listener(active);
    }
  }

  emitDispose(): void {
    for (const listener of Array.from(this.disposeListeners)) {
      listener();
    }
    this.messageListeners.clear();
    this.activeListeners.clear();
    this.disposeListeners.clear();
  }

  postMessage(payload: unknown): Thenable<boolean> {
    return this.host.postMessage(payload);
  }

  reveal(): void {
    this.host.reveal();
  }

  setTitle(title: string): void {
    this.host.setTitle(title);
  }

  onDidReceiveMessage(listener: (message: unknown) => void): vscode.Disposable {
    this.messageListeners.add(listener);
    return { dispose: () => this.messageListeners.delete(listener) };
  }

  onDidChangeActive(listener: (active: boolean) => void): vscode.Disposable {
    this.activeListeners.add(listener);
    return { dispose: () => this.activeListeners.delete(listener) };
  }

  onDidDispose(listener: () => void): vscode.Disposable {
    this.disposeListeners.add(listener);
    return { dispose: () => this.disposeListeners.delete(listener) };
  }
}

interface MultiTabSurfaceAdapter {
  readonly persistHerdrState: boolean;
  readonly closeContainerOnLastTab: boolean;
  readonly defaultRows: number;
  ensureSurfaceVisible(preserveFocus?: boolean): void;
  isSurfaceVisible(): boolean;
  onLastTabClosed?(): void;
  onHerdrTabsChanged?(tabs: Array<{ address: string; title: string }>): void;
  onHerdrInput?(address: string, data: string): void;
  onHerdrActiveChanged?(address: string | undefined): void;
}

function buildMultiTabWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  fontUris: string[],
  config: WebviewTerminalConfig,
  persistHerdrState: boolean
): string {
  const nonce = crypto.randomBytes(16).toString("hex");
  const resttyUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "vendor", "restty.esm.js"));
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "terminalPanelView.js"));
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "terminalPanelView.css"));

  const bootstrap = JSON.stringify({
    resttyUri: resttyUri.toString(),
    fontUrls: fontUris,
    fontSize: config.fontSize,
    renderer: config.renderer,
    ligatures: config.ligatures,
    fontHinting: config.fontHinting,
    maxScrollbackBytes: config.maxScrollbackBytes,
    persistHerdrState,
    acpAssets: acpWebviewAssetUris(webview, extensionUri),
    acpScriptOrder: ACP_WEBVIEW_SCRIPT_ORDER,
    acpMarkup: ACP_CHAT_MARKUP,
    strings: {
      switchToNative: t("webview.herdrTerminal.switchToNative"),
      reconnect: t("webview.herdrTerminal.reconnect"),
      connecting: t("webview.herdrTerminal.connecting"),
      detached: t("webview.herdrTerminal.detached"),
      emptyHint: t("webview.terminalPanel.emptyHint"),
      find: t("webview.terminalPanel.find"),
      findTooltip: t("webview.terminalPanel.findTooltip"),
      searchPlaceholder: t("webview.terminalPanel.searchPlaceholder"),
      searchClear: t("webview.terminalPanel.searchClear"),
      copy: t("webview.terminalPanel.copy"),
      paste: t("webview.terminalPanel.paste"),
      mouseHint: t("webview.terminalPanel.mouseHint"),
      mouseAltScreenHint: t("webview.terminalPanel.mouseAltScreenHint"),
      mouseMenuHint: t("webview.terminalPanel.mouseMenuHint"),
      mouseHintDismiss: t("webview.terminalPanel.mouseHintDismiss"),
      openSessionPreview: t("webview.terminalPanel.openSessionPreview"),
      openSessionPreviewDisabled: t("webview.terminalPanel.openSessionPreviewDisabled"),
      previewHintButton: t("webview.terminalPanel.previewHintButton"),
      ungrouped: t("webview.terminalPanel.ungrouped"),
      openProject: t("menu.project.openProject"),
      openInProject: t("webview.terminalPanel.openInProject")
    }
  }).replace(/</g, "\\u003c");

  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}' 'wasm-unsafe-eval' ${webview.cspSource}`,
    `connect-src ${webview.cspSource} data: blob:`,
    `img-src ${webview.cspSource} data: blob: https:`,
    `font-src ${webview.cspSource} data:`
  ].join("; ");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <link rel="stylesheet" href="${styleUri.toString()}" />
  <title>Agent Terminal</title>
</head>
<body>
  <div id="tabbar" class="tabbar">
    <div id="tabs" class="tabs" role="tablist"></div>
    <div class="tabbar-actions">
      <button id="btn-new-terminal" type="button" title="${t("webview.terminalPanel.newTerminal")}" aria-label="${t("webview.terminalPanel.newTerminal")}">+</button>
      <span id="backend-badge" class="backend-badge"></span>
      <button id="btn-find" type="button" disabled title="${t("webview.terminalPanel.findTooltip")}" aria-label="${t("webview.terminalPanel.find")}">${t("webview.terminalPanel.find")}</button>
      <button id="btn-reconnect" type="button" hidden>${t("webview.herdrTerminal.reconnect")}</button>
      <button id="btn-native" type="button">${t("webview.herdrTerminal.switchToNative")}</button>
    </div>
  </div>
  <div id="stage" class="stage">
    <div id="empty-state" class="empty-state">${t("webview.terminalPanel.emptyHint")}</div>
  </div>
  <script nonce="${nonce}" id="terminal-panel-bootstrap" type="application/json">${bootstrap}</script>
  <script nonce="${nonce}" type="module" src="${scriptUri.toString()}"></script>
</body>
</html>`;
}

function resolveNewTerminalCwd(): string | undefined {
  const activeUri = vscode.window.activeTextEditor?.document.uri;
  const activeFolder = activeUri ? vscode.workspace.getWorkspaceFolder(activeUri) : undefined;
  const folder = activeFolder ?? vscode.workspace.workspaceFolders?.[0];
  return folder?.uri.fsPath;
}

export type AgentTerminalNewSessionAction = "terminal" | "defaultAgent";

export function agentTerminalNewSessionAction(): AgentTerminalNewSessionAction {
  const value = vscode.workspace
    .getConfiguration("agentResume")
    .get<string>("agentTerminalNewSession");
  return value === "terminal" ? "terminal" : "defaultAgent";
}

type SessionPreviewHandler = (ref: TerminalSessionRef) => void | Promise<void>;
type SessionFallbackResolver = (
  term: HcTerminal,
  claimedSessionKeys: ReadonlySet<string>
) => Promise<TerminalSessionRef | undefined>;

class MultiTabWebviewTerminalHost {
  readonly sessions = new Map<string, PanelSession>();
  activeTabId: string | undefined;
  private localShellTerminalSeq = 0;
  private webview: vscode.Webview | undefined;
  private webviewMessageDisposable: vscode.Disposable | undefined;
  private viewReady = false;
  private webviewFocused = false;
  protected extensionUri: vscode.Uri | undefined;
  protected tracker: HerdrSessionTracker | undefined;
  private sessionPreviewHandler: SessionPreviewHandler | undefined;
  private sessionFallbackResolver: SessionFallbackResolver | undefined;
  private previewRevision = 0;
  private trackerListener: vscode.Disposable | undefined;
  private themeListener: vscode.Disposable | undefined;
  private configListener: vscode.Disposable | undefined;

  constructor(private readonly surface: MultiTabSurfaceAdapter) {}

  setExtensionContext(context: vscode.ExtensionContext | undefined): void {
    this.extensionUri = context?.extensionUri;
    this.themeListener?.dispose();
    this.configListener?.dispose();
    this.themeListener = undefined;
    this.configListener = undefined;

    if (!context) {
      return;
    }
    this.themeListener = vscode.window.onDidChangeActiveColorTheme(() => {
      if (this.webview && this.viewReady) {
        void this.webview.postMessage({ type: "syncTheme" });
      }
    });
    this.configListener = onDidChangeWebviewTerminalConfig((config, fontFamilyChanged) => {
      if (!this.webview || !this.viewReady) {
        return;
      }
      let fontUrls: string[] | undefined;
      if (fontFamilyChanged && this.extensionUri) {
        const fonts = resolveLocalTerminalFonts(config.fontFamily);
        this.webview.options = {
          enableScripts: true,
          localResourceRoots: [
            ...acpWebviewResourceRoots(this.extensionUri),
            ...fonts.resourceRoots
          ]
        };
        fontUrls = fonts.fontPaths.map((p) =>
          this.webview!.asWebviewUri(vscode.Uri.file(p)).toString()
        );
      }
      void this.webview.postMessage({ type: "updateConfig", config, ...(fontUrls ? { fontUrls } : {}) });
    });
  }

  setSessionPreviewHandler(
    handler: SessionPreviewHandler | undefined,
    fallbackResolver?: SessionFallbackResolver
  ): void {
    this.sessionPreviewHandler = handler;
    this.sessionFallbackResolver = fallbackResolver;
    this.refreshPreviewAvailability();
  }

  refreshPreviewAvailability(): void {
    this.previewRevision += 1;
    for (const session of this.sessions.values()) {
      if (session.kind === "herdr") {
        this.syncPreviewAvailability(session);
      }
    }
  }

  setTracker(tracker: HerdrSessionTracker | undefined): void {
    this.trackerListener?.dispose();
    this.trackerListener = undefined;
    this.tracker = tracker;
    if (!tracker) {
      return;
    }
    this.trackerListener = tracker.onDidChange(() => {
      const daemonAvailable = tracker.isDaemonAvailable();
      for (const session of Array.from(this.sessions.values())) {
        if (session.kind !== "herdr") {
          continue;
        }
        const term = daemonAvailable ? tracker.getTerminalByAddress(session.address) : undefined;
        if (term?.state === "live") {
          session.seenLive = true;
        }
        const decision = classifyHerdrTabSnapshot({
          seenLive: session.seenLive,
          daemonAvailable,
          terminal: term
        });
        if (decision === "close") {
          this.closeSession(session.tabId, false);
          continue;
        }
        if (decision === "verify" && !session.verifyingExit) {
          session.verifyingExit = true;
          const verifySeq = session.seq;
          void resolveHerdrMissingSnapshotClose({
            seenLive: session.seenLive,
            daemonAvailable,
            lookupTerminal: () =>
              tracker.client.getTerminal(session.address, HERDR_EXIT_CHECK_TIMEOUT_MS)
          })
            .then((shouldClose) => {
              if (
                shouldClose &&
                session.seq === verifySeq &&
                this.sessions.has(session.tabId) &&
                tracker.isDaemonAvailable()
              ) {
                this.closeSession(session.tabId, false);
              }
            })
            .finally(() => {
              session.verifyingExit = false;
            });
        }
        this.refreshProjectGroup(session);
        this.syncPreviewAvailability(session);
        if (daemonAvailable && session.waitingForDaemon && !session.stream) {
          session.waitingForDaemon = false;
          void this.attachHerdrSession(session);
        }
      }
    });
    for (const session of this.sessions.values()) {
      if (session.kind === "herdr") {
        this.refreshProjectGroup(session);
        this.syncPreviewAvailability(session);
      }
    }
  }

  attachWebview(webview: vscode.Webview, fontResourceRoots?: vscode.Uri[]): void {
    const extensionUri = this.extensionUri;
    if (!extensionUri) {
      return;
    }

    this.webviewMessageDisposable?.dispose();
    this.webview = webview;
    this.viewReady = false;
    this.webviewFocused = false;
    publishTerminalHostFocus(this, false);

    const config = readWebviewTerminalConfig();
    const fonts = resolveLocalTerminalFonts(config.fontFamily);
    webview.options = {
      enableScripts: true,
      localResourceRoots: [
        ...acpWebviewResourceRoots(extensionUri),
        ...(fontResourceRoots ?? fonts.resourceRoots)
      ]
    };

    const fontUris = fonts.fontPaths.map((p) =>
      webview.asWebviewUri(vscode.Uri.file(p)).toString()
    );
    webview.html = buildMultiTabWebviewHtml(
      webview,
      extensionUri,
      fontUris,
      config,
      this.surface.persistHerdrState
    );

    for (const session of this.sessions.values()) {
      if (session.kind === "acp") {
        session.acpSurface.setWebview(webview);
        session.acpSurface.clearReady();
        this.maybeCreateAcpController(session);
      }
    }

    this.webviewMessageDisposable = webview.onDidReceiveMessage((msg: IncomingPanelMessage) => {
      if (!msg || typeof msg.type !== "string") {
        return;
      }
      this.handleMessage(msg);
    });
  }

  detachWebview(closeAllSessions: boolean): void {
    this.webviewMessageDisposable?.dispose();
    this.webviewMessageDisposable = undefined;
    this.webview = undefined;
    this.viewReady = false;
    this.webviewFocused = false;
    publishTerminalHostFocus(this, false);
    if (closeAllSessions) {
      for (const session of this.sessions.values()) {
        session.seq += 1;
        if (session.kind === "acp") {
          session.acpSurface.clearReady();
          session.controller?.dispose();
          continue;
        }
        this.teardownSession(session);
      }
      this.sessions.clear();
      this.activeTabId = undefined;
      this.notifyHerdrStateChanged();
      return;
    }
    // Bottom panel WebviewView disposed: tear down & drop local PTYs so they cannot leak or
    // re-run commands on reopen; tear down Herdr streams while preserving Herdr tab entries for re-attach,
    // and preserve ACP chats in place so reattaching the panel restores their tabs.
    for (const [tabId, session] of Array.from(this.sessions.entries())) {
      session.seq += 1;
      if (session.kind === "acp") {
        session.acpSurface.clearReady();
        continue;
      }
      this.teardownSession(session);
      if (session.kind === "local") {
        this.sessions.delete(tabId);
        if (this.activeTabId === tabId) {
          this.activeTabId = undefined;
        }
      }
    }
    if (!this.activeTabId && this.sessions.size > 0) {
      this.activeTabId = this.sessions.keys().next().value;
    }
    this.notifyHerdrStateChanged();
  }

  hasHerdr(address: string): boolean {
    return this.sessions.has(this.herdrTabId(address));
  }

  revealHerdr(address: string, preserveFocus = false): boolean {
    const tabId = this.herdrTabId(address);
    if (!this.sessions.has(tabId)) {
      return false;
    }
    this.activateTab(tabId);
    this.surface.ensureSurfaceVisible(preserveFocus);
    return true;
  }

  closeHerdr(address: string): boolean {
    const tabId = this.herdrTabId(address);
    if (!this.sessions.has(tabId)) {
      return false;
    }
    this.closeSession(tabId, false);
    return true;
  }

  getOpenHerdrAddresses(): string[] {
    const addresses: string[] = [];
    for (const session of this.sessions.values()) {
      if (session.kind === "herdr") {
        addresses.push(session.address);
      }
    }
    return addresses;
  }

  snapshotTransferredTabs(): TransferredTerminalTab[] {
    const tabs: TransferredTerminalTab[] = [];
    for (const session of this.sessions.values()) {
      const active = session.tabId === this.activeTabId;
      if (session.kind === "herdr") {
        tabs.push({
          kind: "herdr",
          address: session.address,
          title: session.shortTitle,
          projectKey: session.projectKey,
          active
        });
      } else if (session.kind === "local") {
        const options = session.options;
        tabs.push({
          kind: "local",
          key: options.key,
          title: session.title,
          cwd: options.cwd,
          command: options.command,
          initialText: options.initialText,
          provider: options.provider,
          projectPath: options.projectPath,
          projectKey: session.projectKey,
          active
        });
      }
    }
    return tabs;
  }

  async closeTransferredTabs(tabs: TransferredTerminalTab[]): Promise<void> {
    const exits: Promise<void>[] = [];
    for (const tab of tabs) {
      const tabId = tab.kind === "herdr" ? this.herdrTabId(tab.address) : this.localTabId(tab.key);
      const session = this.sessions.get(tabId);
      if (!session) {
        continue;
      }
      if (session.kind === "local" && session.pty) {
        const pty = session.pty;
        exits.push(
          new Promise<void>((resolve) => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const finish = (): void => {
              if (settled) {
                return;
              }
              settled = true;
              clearTimeout(timer);
              resolve();
            };
            timer = setTimeout(finish, 1000);
            pty.onExit(finish);
          })
        );
      }
      this.closeSession(tabId, false);
    }
    await Promise.all(exits);
  }

  showSurface(preserveFocus = false): void {
    this.surface.ensureSurfaceVisible(preserveFocus);
  }

  closeFocusedSession(): boolean {
    if (!this.isEffectivelyFocused()) {
      return false;
    }
    const tabId = this.activeTabId;
    if (!tabId || !this.sessions.has(tabId)) {
      return false;
    }
    const session = this.sessions.get(tabId);
    if (session?.kind === "acp" && session.pinned) {
      return false;
    }
    this.closeSession(tabId, false);
    return true;
  }

  newFocusedSession(): boolean {
    if (!this.isEffectivelyFocused()) {
      return false;
    }
    this.openNewLocalTerminal();
    return true;
  }

  isFocused(): boolean {
    return this.isEffectivelyFocused();
  }

  private isEffectivelyFocused(): boolean {
    return this.webviewFocused && this.surface.isSurfaceVisible();
  }

  getActiveHerdrAddress(): string | undefined {
    if (!this.isEffectivelyFocused()) {
      return undefined;
    }
    const session = this.activeTabId ? this.sessions.get(this.activeTabId) : undefined;
    return session && session.kind === "herdr" ? session.address : undefined;
  }

  async sendHerdrInput(address: string, text: string, preserveFocus = false): Promise<boolean> {
    const session = this.sessions.get(this.herdrTabId(address));
    if (!session || session.kind !== "herdr" || !text) {
      return false;
    }
    if (!preserveFocus) {
      this.activateTab(session.tabId);
      this.surface.ensureSurfaceVisible(false);
    }
    if (session.stream && session.connectionState === "connected" && !session.prefillTimer) {
      session.stream.writeData(formatTerminalPaste(text, session.bracketedPaste.enabled));
      return true;
    }
    if (session.connectionState === "connecting" || session.prefillTimer) {
      session.pendingPrefill.push(text);
      return true;
    }
    if (session.connectionState === "detached") {
      const tracker = this.tracker ?? session.tracker;
      if (!tracker || !tracker.isDaemonAvailable()) {
        return false;
      }
      session.pendingPrefill.push(text);
      void this.attachHerdrSession(session);
      return true;
    }
    return false;
  }

  openHerdr(
    tracker: HerdrSessionTracker,
    address: string,
    title: string,
    onFallbackToNative: () => void,
    activate = true,
    revealSurface = true,
    preserveFocus = false
  ): void {
    const tabId = this.herdrTabId(address);
    const existing = this.sessions.get(tabId);
    if (existing) {
      this.refreshProjectGroup(existing);
      if (activate) {
        this.activateTab(tabId);
        if (revealSurface) {
          this.surface.ensureSurfaceVisible(preserveFocus);
        }
      }
      return;
    }

    const session: HerdrPanelSession = {
      kind: "herdr",
      tabId,
      address,
      title: `Herdr: ${title} (${address})`,
      shortTitle: title,
      tracker,
      connectionState: "connecting",
      seq: 0,
      dims: { cols: 120, rows: this.surface.defaultRows },
      projectKey: "",
      projectLabel: "",
      projectPath: "",
      projectSourcePath: "",
      projectLoaded: false,
      projectSeq: 0,
      canPreview: Boolean(this.resolveDirectHerdrSessionRef(tracker, address)),
      bracketedPaste: new BracketedPasteTracker(),
      pendingPrefill: [],
      waitingForDaemon: false,
      seenLive: (this.tracker ?? tracker).getTerminalByAddress(address)?.state === "live",
      verifyingExit: false,
      previewSeq: 0,
      onFallbackToNative
    };
    this.sessions.set(tabId, session);
    if (activate || !this.activeTabId) {
      this.activeTabId = tabId;
    }
    this.notifyHerdrTabsChanged();
    this.notifyAcpSurfaceActive();
    this.notifyWebviewTabOpened(session, activate);
    this.refreshProjectGroup(session);
    this.syncPreviewAvailability(session);
    if (activate && revealSurface) {
      this.surface.ensureSurfaceVisible(preserveFocus);
    }
    this.notifyHerdrStateChanged();
  }

  openLocal(options: OpenLocalWebviewTerminalOptions, behavior?: OpenLocalTerminalBehavior): void {
    const activate = behavior?.activate !== false;
    const revealSurface = behavior?.revealSurface !== false;
    const preserveFocus = behavior?.preserveFocus === true;
    const tabId = this.localTabId(options.key);
    const existing = this.sessions.get(tabId);
    if (existing) {
      this.refreshProjectGroup(existing);
      if (activate) {
        this.activateTab(tabId);
        if (revealSurface) {
          this.surface.ensureSurfaceVisible(preserveFocus);
        }
      }
      return;
    }

    const session: LocalPanelSession = {
      kind: "local",
      tabId,
      title: options.title,
      shortTitle: options.title,
      options,
      connectionState: "connecting",
      seq: 0,
      dims: { cols: 120, rows: this.surface.defaultRows },
      projectKey: "",
      projectLabel: "",
      projectPath: "",
      projectSourcePath: "",
      projectLoaded: false,
      projectSeq: 0,
      canPreview: Boolean(parseLocalTerminalSessionRef(options.key, options.provider)),
      bracketedPaste: new BracketedPasteTracker(),
      hibernated: false,
      replayBuffer: "",
      onFallbackToNative: options.onFallbackToNative
    };
    this.sessions.set(tabId, session);
    if (activate || !this.activeTabId) {
      this.activeTabId = tabId;
    }
    this.notifyWebviewTabOpened(session, activate);
    this.notifyAcpSurfaceActive();
    this.refreshProjectGroup(session);
    if (activate && revealSurface) {
      this.surface.ensureSurfaceVisible(preserveFocus);
    }
  }

  openAcpTab(request: AcpWebviewTabRequest): void {
    const tabId = this.acpTabId(request.chatId);
    const existing = this.sessions.get(tabId);
    if (existing) {
      if (existing.kind === "acp") {
        this.activateTab(tabId);
        this.surface.ensureSurfaceVisible();
      }
      return;
    }

    const surface = new AcpWebviewTabSurface(tabId, {
      getWebview: () => this.webview,
      isActive: () => this.activeTabId === tabId,
      postMessage: (payload) => this.postAcpMessage(tabId, payload),
      reveal: () => {
        this.activateTab(tabId);
        this.surface.ensureSurfaceVisible();
      },
      setTitle: (title) => this.setAcpTabTitle(tabId, title)
    });
    const session: AcpPanelSession = {
      kind: "acp",
      tabId,
      chatId: request.chatId,
      title: request.title,
      shortTitle: request.shortTitle,
      connectionState: "connected",
      seq: 0,
      dims: { cols: 120, rows: this.surface.defaultRows },
      projectKey: "",
      projectLabel: "",
      projectPath: "",
      projectSourcePath: "",
      projectLoaded: false,
      projectSeq: 0,
      canPreview: false,
      bracketedPaste: new BracketedPasteTracker(),
      acpProjectPath: request.projectPath,
      ...(request.pinned ? { pinned: true } : {}),
      ...(request.variant ? { variant: request.variant } : {}),
      acpCreate: request.create,
      acpSurface: surface,
      onFallbackToNative: () => {}
    };
    this.sessions.set(tabId, session);
    this.activeTabId = tabId;
    this.notifyWebviewTabOpened(session, true);
    this.notifyAcpSurfaceActive();
    this.refreshProjectGroup(session);
    this.surface.ensureSurfaceVisible();
    if (this.webview) {
      surface.setWebview(this.webview);
    }
    this.maybeCreateAcpController(session);
  }

  private acpTabId(chatId: string): string {
    return `acp:${chatId}`;
  }

  private maybeCreateAcpController(session: AcpPanelSession): void {
    if (session.controller || !this.webview || !session.acpSurface.hasWebview()) {
      return;
    }
    session.acpSurface.setWebview(this.webview);
    session.controller = session.acpCreate(session.acpSurface);
  }

  private postAcpMessage(tabId: string, payload: unknown): Thenable<boolean> {
    const session = this.sessions.get(tabId);
    if (
      !this.webview ||
      !this.viewReady ||
      session?.kind !== "acp" ||
      !session.acpSurface.isReady()
    ) {
      return Promise.resolve(false);
    }
    return this.webview.postMessage({
      ...(payload && typeof payload === "object" ? payload : {}),
      __acpViewId: tabId
    });
  }

  private setAcpTabTitle(tabId: string, title: string): void {
    const session = this.sessions.get(tabId);
    if (!session || session.kind !== "acp" || !title || session.title === title) {
      return;
    }
    session.title = title;
    if (this.webview && this.viewReady) {
      void this.webview.postMessage({ type: "updateTabTitle", tabId, title });
    }
  }

  private notifyAcpSurfaceActive(): void {
    for (const session of this.sessions.values()) {
      if (session.kind === "acp") {
        session.acpSurface.emitActive(session.tabId === this.activeTabId);
      }
    }
  }

  private openNewLocalTerminal(): void {
    let index = ++this.localShellTerminalSeq;
    while (this.sessions.has(this.localTabId(`shell:${index}`))) {
      index = ++this.localShellTerminalSeq;
    }
    const title = t("terminal.nameLocal", index);
    const cwd = resolveNewTerminalCwd();
    const openNative = (): void => {
      const terminal = vscode.window.createTerminal({
        name: title,
        cwd,
        location: vscode.TerminalLocation.Panel
      });
      terminal.show();
    };
    this.openLocal({
      key: `shell:${index}`,
      title,
      cwd,
      onFallbackToNative: openNative
    });
  }

  listLocalNoteTargets(): LocalWebviewNoteTarget[] {
    const targets: LocalWebviewNoteTarget[] = [];
    for (const session of this.sessions.values()) {
      if (
        session.kind !== "local" ||
        !session.options.provider ||
        session.connectionState !== "connected"
      ) {
        continue;
      }
      targets.push({
        id: `webview-tab:${session.options.key}`,
        label: session.title,
        provider: session.options.provider,
        projectPath: session.options.projectPath ?? session.options.cwd ?? "",
        insertText: async (text: string) => {
          if (!session.pty || session.connectionState !== "connected" || !text) {
            return false;
          }
          session.pty.write(formatTerminalPaste(text, session.bracketedPaste.enabled));
          this.activateTab(session.tabId);
          this.surface.ensureSurfaceVisible();
          return true;
        }
      });
    }
    return targets;
  }

  syncHerdrFocus(): void {
    const focused = this.isEffectivelyFocused();
    publishTerminalHostFocus(this, focused);
    for (const session of this.sessions.values()) {
      if (session.kind === "herdr") {
        const isActiveFocused = focused && session.tabId === this.activeTabId;
        session.stream?.focus(isActiveFocused);
        if (isActiveFocused) {
          session.stream?.resize(session.dims.cols, session.dims.rows);
        }
      }
    }
  }

  disposeAll(): void {
    this.trackerListener?.dispose();
    this.themeListener?.dispose();
    this.configListener?.dispose();
    this.trackerListener = undefined;
    this.themeListener = undefined;
    this.configListener = undefined;
    this.detachWebview(true);
  }

  private herdrTabId(address: string): string {
    return `herdr:${address}`;
  }

  private localTabId(key: string): string {
    return `local:${key}`;
  }

  private activateTab(tabId: string): void {
    if (!this.sessions.has(tabId)) {
      return;
    }
    this.activeTabId = tabId;
    if (this.webview && this.viewReady) {
      void this.webview.postMessage({ type: "activateTab", tabId });
    }
    this.notifyAcpSurfaceActive();
    this.syncHerdrFocus();
    this.notifyHerdrStateChanged();
  }

  private notifyHerdrStateChanged(): void {
    this.surface.onHerdrActiveChanged?.(this.getActiveHerdrAddress());
  }

  private notifyHerdrTabsChanged(): void {
    if (!this.surface.onHerdrTabsChanged) {
      return;
    }
    const herdrTabs: Array<{ address: string; title: string }> = [];
    for (const session of this.sessions.values()) {
      if (session.kind === "herdr") {
        herdrTabs.push({ address: session.address, title: session.shortTitle });
      }
    }
    this.surface.onHerdrTabsChanged(herdrTabs);
  }

  private notifyWebviewTabOpened(session: PanelSession, activate: boolean): void {
    if (!this.webview || !this.viewReady) {
      return;
    }
    void this.webview.postMessage({
      type: "openTab",
      tab: this.tabPayload(session),
      activate
    });
  }

  private tabPayload(session: PanelSession): {
    tabId: string;
    title: string;
    shortTitle: string;
    projectKey: string;
    projectLabel: string;
    projectPath: string;
    canPreview: boolean;
    kind: PanelSession["kind"];
    chatId?: string;
    pinned?: boolean;
    variant?: "long-chat";
  } {
    return {
      tabId: session.tabId,
      title: session.title,
      shortTitle: session.shortTitle,
      projectKey: session.projectKey,
      projectLabel: session.projectLabel,
      projectPath: session.projectPath,
      canPreview: session.canPreview,
      kind: session.kind,
      ...(session.kind === "acp" ? { chatId: session.chatId } : {}),
      ...(session.kind === "acp" && session.pinned ? { pinned: true } : {}),
      ...(session.kind === "acp" && session.variant ? { variant: session.variant } : {})
    };
  }

  private resolveDirectHerdrSessionRef(
    tracker: HerdrSessionTracker | undefined,
    address: string
  ): TerminalSessionRef | undefined {
    const activeTracker = this.tracker ?? tracker;
    const term = activeTracker?.getTerminalByAddress(address);
    return resolveHerdrTerminalSessionRef(
      term,
      activeTracker ? (t, provider) => activeTracker.runningSessionOf(t, provider) : undefined
    );
  }

  private async resolveSessionRefForPreview(
    session: PanelSession
  ): Promise<TerminalSessionRef | undefined> {
    if (session.kind === "local") {
      return parseLocalTerminalSessionRef(session.options.key, session.options.provider);
    }
    if (session.kind !== "herdr") {
      return undefined;
    }
    const direct = this.resolveDirectHerdrSessionRef(session.tracker, session.address);
    if (direct) {
      return direct;
    }
    const activeTracker = this.tracker ?? session.tracker;
    const term = activeTracker?.getTerminalByAddress(session.address);
    const lookup = extractHerdrTitleLookupKey(term);
    if (!term || !this.sessionFallbackResolver || !lookup) {
      session.previewSeq += 1;
      session.previewRef = undefined;
      session.previewLookupKey = undefined;
      this.publishCanPreview(session, false);
      return undefined;
    }
    const claimed = collectClaimedHerdrSessionKeys(
      activeTracker?.getTerminals() ?? [],
      session.address,
      activeTracker ? (t, provider) => activeTracker.runningSessionOf(t, provider) : undefined
    );
    const lookupKey = `${this.previewRevision}\0${lookup.provider}\0${lookup.title.toLowerCase()}\0${lookup.dirs.join("|")}\0${[...claimed].sort().join(",")}`;
    if (session.previewLookupKey === lookupKey && session.previewRef) {
      return session.previewRef;
    }
    session.previewLookupKey = lookupKey;
    session.previewRef = undefined;
    const seq = ++session.previewSeq;
    const ref = await this.sessionFallbackResolver(term, claimed).catch(() => undefined);
    if (session.previewSeq === seq && this.sessions.get(session.tabId) === session) {
      session.previewRef = ref;
      this.publishCanPreview(session, Boolean(ref));
      return ref;
    }
    return undefined;
  }

  private publishCanPreview(session: PanelSession, canPreview: boolean): void {
    if (session.canPreview === canPreview) {
      return;
    }
    session.canPreview = canPreview;
    if (!this.webview || !this.viewReady) {
      return;
    }
    void this.webview.postMessage({
      type: "updateTabPreview",
      tabId: session.tabId,
      canPreview
    });
  }

  private syncPreviewAvailability(session: PanelSession): void {
    if (session.kind === "local") {
      this.publishCanPreview(
        session,
        Boolean(parseLocalTerminalSessionRef(session.options.key, session.options.provider))
      );
      return;
    }
    if (session.kind !== "herdr") {
      this.publishCanPreview(session, false);
      return;
    }
    const direct = this.resolveDirectHerdrSessionRef(session.tracker, session.address);
    if (direct) {
      session.previewSeq += 1;
      session.previewRef = direct;
      session.previewLookupKey = undefined;
      this.publishCanPreview(session, true);
      return;
    }
    const activeTracker = this.tracker ?? session.tracker;
    const term = activeTracker?.getTerminalByAddress(session.address);
    const lookup = extractHerdrTitleLookupKey(term);
    if (!term || !lookup || !this.sessionFallbackResolver) {
      session.previewSeq += 1;
      session.previewRef = undefined;
      session.previewLookupKey = undefined;
      this.publishCanPreview(session, false);
      return;
    }
    const claimed = collectClaimedHerdrSessionKeys(
      activeTracker?.getTerminals() ?? [],
      session.address,
      activeTracker ? (t, provider) => activeTracker.runningSessionOf(t, provider) : undefined
    );
    const lookupKey = `${this.previewRevision}\0${lookup.provider}\0${lookup.title.toLowerCase()}\0${lookup.dirs.join("|")}\0${[...claimed].sort().join(",")}`;
    if (session.previewLookupKey === lookupKey) {
      return;
    }
    session.previewLookupKey = lookupKey;
    session.previewRef = undefined;
    this.publishCanPreview(session, false);
    const seq = ++session.previewSeq;
    void this.sessionFallbackResolver(term, claimed)
      .then((ref) => {
        if (session.previewSeq !== seq || this.sessions.get(session.tabId) !== session) {
          return;
        }
        session.previewRef = ref;
        this.publishCanPreview(session, Boolean(ref));
      })
      .catch(() => {
        if (session.previewSeq !== seq || this.sessions.get(session.tabId) !== session) {
          return;
        }
        session.previewLookupKey = undefined;
      });
  }

  private projectSourcePathFor(session: PanelSession): string {
    if (session.kind === "acp") {
      return session.acpProjectPath.trim();
    }
    if (session.kind === "local") {
      return session.options.projectPath?.trim() || session.options.cwd?.trim() || "";
    }
    const tracker = this.tracker ?? session.tracker;
    const term = tracker?.getTerminalByAddress(session.address);
    if (!term) {
      return "";
    }
    return term.labels?.workspace?.trim() || term.foreground?.cwd?.trim() || term.cwd?.trim() || "";
  }

  private refreshProjectGroup(session: PanelSession): void {
    if (session.kind === "acp" && session.pinned) {
      session.projectLoaded = true;
      this.applyProjectGroup(session, undefined);
      return;
    }
    const sourcePath = this.projectSourcePathFor(session);
    if (session.projectLoaded && session.projectSourcePath === sourcePath) {
      return;
    }
    session.projectSourcePath = sourcePath;
    const seq = ++session.projectSeq;
    if (!sourcePath) {
      session.projectLoaded = true;
      this.applyProjectGroup(session, undefined);
      return;
    }
    void resolveTerminalProjectGroup(loadCatalogSettings().dbPath, sourcePath)
      .then((group) => {
        if (seq !== session.projectSeq || this.sessions.get(session.tabId) !== session) {
          return;
        }
        session.projectLoaded = true;
        this.applyProjectGroup(session, group);
      })
      .catch(() => {
        if (seq !== session.projectSeq || this.sessions.get(session.tabId) !== session) {
          return;
        }
        session.projectLoaded = false;
        this.applyProjectGroup(session, undefined);
      });
  }

  private applyProjectGroup(session: PanelSession, group: { key: string; label: string; path: string } | undefined): void {
    const projectKey = group?.key ?? "";
    const projectLabel = group?.label ?? "";
    const projectPath = group?.path ?? "";
    if (
      session.projectKey === projectKey &&
      session.projectLabel === projectLabel &&
      session.projectPath === projectPath
    ) {
      return;
    }
    session.projectKey = projectKey;
    session.projectLabel = projectLabel;
    session.projectPath = projectPath;
    if (!this.webview || !this.viewReady) {
      return;
    }
    void this.webview.postMessage({
      type: "updateTabProject",
      tabId: session.tabId,
      projectKey,
      projectLabel,
      projectPath
    });
  }

  private async openSessionProject(session: PanelSession, resume: boolean): Promise<void> {
    if (!session.projectKey || !session.projectPath) {
      return;
    }
    const projectId = session.projectKey.startsWith("id:") ? session.projectKey.slice(3) : undefined;
    const node = {
      kind: "project",
      projectPath: session.projectPath,
      projectId,
      groupKey: session.projectKey,
      terminalGroupKey: session.projectKey,
      sessions: []
    };
    if (!resume) {
      await vscode.commands.executeCommand("agentResume.openFolder", node);
      return;
    }
    const status = await vscode.commands.executeCommand<"opened" | "empty" | "cancelled">(
      "agentResume.openProject",
      node
    );
    if (status === "empty") {
      await vscode.commands.executeCommand("agentResume.openFolder", node);
    }
  }

  private handleMessage(msg: IncomingPanelMessage): void {
    const acpViewId = typeof msg.__acpViewId === "string" ? msg.__acpViewId : undefined;
    if (acpViewId) {
      const acpSession = this.sessions.get(acpViewId);
      if (!acpSession || acpSession.kind !== "acp") {
        return;
      }
      if (msg.type === "ready") {
        acpSession.acpSurface.markReady();
      }
      acpSession.acpSurface.dispatchMessage(msg);
      return;
    }
    switch (msg.type) {
      case "viewReady": {
        this.viewReady = true;
        const tabs = Array.from(this.sessions.values()).map((s) => this.tabPayload(s));
        void this.webview?.postMessage({
          type: "syncTabs",
          tabs,
          activeTabId: this.activeTabId ?? tabs[0]?.tabId ?? null
        });
        return;
      }
      case "newTerminal": {
        if (agentTerminalNewSessionAction() === "defaultAgent") {
          void vscode.commands.executeCommand("agentResume.newActiveTerminalSession", "panel");
        } else {
          this.openNewLocalTerminal();
        }
        return;
      }
      case "selectTab": {
        if (typeof msg.tabId === "string" && this.sessions.has(msg.tabId)) {
          this.activeTabId = msg.tabId;
          this.notifyAcpSurfaceActive();
          this.syncHerdrFocus();
          this.notifyHerdrStateChanged();
        }
        return;
      }
      case "surfaceFocus": {
        this.webviewFocused = true;
        this.syncHerdrFocus();
        this.notifyHerdrStateChanged();
        return;
      }
      case "surfaceBlur": {
        this.webviewFocused = false;
        this.syncHerdrFocus();
        this.notifyHerdrStateChanged();
        return;
      }
      case "closeTab": {
        if (typeof msg.tabId === "string") {
          const target = this.sessions.get(msg.tabId);
          if (target?.kind === "acp" && target.pinned) {
            return;
          }
          this.closeSession(msg.tabId, false);
        }
        return;
      }
      case "openTabProject": {
        const session = typeof msg.tabId === "string" ? this.sessions.get(msg.tabId) : undefined;
        if (session) {
          void this.openSessionProject(session, false);
        }
        return;
      }
      case "openGroupProject": {
        const session = typeof msg.tabId === "string" ? this.sessions.get(msg.tabId) : undefined;
        if (session) {
          void this.openSessionProject(session, true);
        }
        return;
      }
      case "openSessionPreview": {
        const tabId = typeof msg.tabId === "string" ? msg.tabId : this.activeTabId;
        const session = tabId ? this.sessions.get(tabId) : undefined;
        if (!session || !this.sessionPreviewHandler) {
          void vscode.window.showInformationMessage(t("notification.terminalNoPreviewSession"));
          return;
        }
        const handler = this.sessionPreviewHandler;
        void this.resolveSessionRefForPreview(session).then((ref) => {
          if (!ref) {
            void vscode.window.showInformationMessage(t("notification.terminalNoPreviewSession"));
            return;
          }
          void handler(ref);
        });
        return;
      }
      case "hibernateTab": {
        const session = typeof msg.tabId === "string" ? this.sessions.get(msg.tabId) : undefined;
        if (!session) {
          return;
        }
        if (session.kind === "herdr") {
          session.seq += 1;
          this.teardownSession(session);
        } else if (session.kind === "local") {
          session.hibernated = true;
          session.batcher?.dispose();
          session.batcher = undefined;
        }
        return;
      }
      case "tabReady": {
        const session = typeof msg.tabId === "string" ? this.sessions.get(msg.tabId) : undefined;
        if (!session) {
          return;
        }
        const cols = typeof msg.cols === "number" && msg.cols > 0 ? Math.floor(msg.cols) : 120;
        const rows =
          typeof msg.rows === "number" && msg.rows > 0 ? Math.floor(msg.rows) : this.surface.defaultRows;
        session.dims = { cols, rows };
        if (session.kind === "herdr") {
          void this.attachHerdrSession(session);
        } else if (session.kind === "local") {
          if (session.pty && session.connectionState === "connected") {
            this.wakeLocalSession(session);
          } else {
            this.startLocalSession(session, true);
          }
        }
        return;
      }
      case "input": {
        const session = typeof msg.tabId === "string" ? this.sessions.get(msg.tabId) : undefined;
        if (!session || typeof msg.data !== "string" || !msg.data) {
          return;
        }
        if (session.connectionState !== "connected") {
          return;
        }
        if (session.kind === "herdr") {
          session.stream?.writeData(msg.data);
          this.surface.onHerdrInput?.(session.address, msg.data);
        } else if (session.kind === "local") {
          session.pty?.write(msg.data);
        }
        return;
      }
      case "resize": {
        const session = typeof msg.tabId === "string" ? this.sessions.get(msg.tabId) : undefined;
        if (!session) {
          return;
        }
        const cols = typeof msg.cols === "number" && msg.cols > 0 ? Math.floor(msg.cols) : 0;
        const rows = typeof msg.rows === "number" && msg.rows > 0 ? Math.floor(msg.rows) : 0;
        if (cols > 0 && rows > 0) {
          session.dims = { cols, rows };
          if (session.kind === "herdr") {
            session.stream?.resize(cols, rows);
          } else if (session.kind === "local") {
            session.pty?.resize(cols, rows);
          }
        }
        return;
      }
      case "reconnect": {
        const session = typeof msg.tabId === "string" ? this.sessions.get(msg.tabId) : undefined;
        if (!session) {
          return;
        }
        if (session.kind === "herdr") {
          void this.attachHerdrSession(session);
        } else if (session.kind === "local") {
          this.startLocalSession(session, false);
        }
        return;
      }
      case "switchToNative": {
        const tabId = typeof msg.tabId === "string" ? msg.tabId : this.activeTabId;
        if (tabId && this.sessions.get(tabId)?.kind !== "acp") {
          this.closeSession(tabId, true);
        }
        return;
      }
      case "initFailed": {
        const tabId = typeof msg.tabId === "string" ? msg.tabId : this.activeTabId;
        if (tabId && this.sessions.get(tabId)?.kind === "acp") {
          return;
        }
        const reason = typeof msg.reason === "string" && msg.reason ? msg.reason : "GPU/WASM error";
        void vscode.window.showWarningMessage(t("notification.herdrWebviewFallbackNative", reason));
        if (tabId) {
          this.closeSession(tabId, true);
        }
        return;
      }
    }
  }

  private closeSession(tabId: string, fallbackToNative: boolean): void {
    const session = this.sessions.get(tabId);
    if (!session) {
      return;
    }
    const orderedKeys = Array.from(this.sessions.keys());
    const closedIdx = orderedKeys.indexOf(tabId);

    session.seq += 1;
    this.teardownSession(session);
    if (session.kind === "acp") {
      session.acpSurface.clearReady();
      session.controller?.dispose();
    }
    this.sessions.delete(tabId);
    if (session.kind === "herdr") {
      this.notifyHerdrTabsChanged();
    }

    const activeChanged = this.activeTabId === tabId;
    if (activeChanged) {
      const remaining = orderedKeys.filter((k) => k !== tabId);
      this.activeTabId =
        remaining.length > 0 ? remaining[Math.min(Math.max(0, closedIdx), remaining.length - 1)] : undefined;
    }
    if (this.webview && this.viewReady) {
      void this.webview.postMessage({
        type: "removeTab",
        tabId,
        nextActiveTabId: this.activeTabId ?? null
      });
    }
    this.notifyAcpSurfaceActive();
    if (activeChanged) {
      this.syncHerdrFocus();
    }
    this.notifyHerdrStateChanged();
    if (this.sessions.size === 0 && this.surface.closeContainerOnLastTab) {
      this.surface.onLastTabClosed?.();
    }
    if (fallbackToNative) {
      session.onFallbackToNative();
    }
  }

  private teardownSession(session: PanelSession): void {
    if (session.kind === "acp") {
      return;
    }
    session.batcher?.dispose();
    session.batcher = undefined;
    session.kittyState = undefined;
    session.bracketedPaste.reset();
    if (session.kind === "herdr") {
      if (session.prefillTimer) {
        clearTimeout(session.prefillTimer);
        session.prefillTimer = undefined;
      }
      session.stream?.close();
      session.stream = undefined;
      session.connectionState = "detached";
      session.decoder = undefined;
    } else {
      if (session.commandTimer) {
        clearTimeout(session.commandTimer);
        session.commandTimer = undefined;
      }
      if (session.initialTextTimer) {
        clearTimeout(session.initialTextTimer);
        session.initialTextTimer = undefined;
      }
      session.pty?.kill();
      session.pty = undefined;
      session.hibernated = false;
      session.replayBuffer = "";
    }
  }

  private wakeLocalSession(session: LocalPanelSession): void {
    const seq = session.seq;
    session.hibernated = false;
    session.batcher?.dispose();
    session.batcher = new OutputBatcher((merged) => {
      if (session.seq === seq && this.sessions.has(session.tabId) && !session.hibernated) {
        void this.webview?.postMessage({
          type: "output",
          tabId: session.tabId,
          data: merged
        });
      }
    });
    session.pty?.resize(session.dims.cols, session.dims.rows);
    void this.webview?.postMessage({ type: "connected", tabId: session.tabId });
    if (session.replayBuffer) {
      void this.webview?.postMessage({
        type: "output",
        tabId: session.tabId,
        data: session.replayBuffer
      });
    }
  }

  private async attachHerdrSession(session: HerdrPanelSession): Promise<void> {
    const seq = ++session.seq;
    this.teardownSession(session);
    if (!this.sessions.has(session.tabId)) {
      return;
    }

    session.connectionState = "connecting";
    session.waitingForDaemon = false;
    const tracker = this.tracker ?? session.tracker;

    if (!tracker.isDaemonAvailable()) {
      const ready = await tracker.ensureDaemonReady();
      if (session.seq !== seq || !this.sessions.has(session.tabId)) {
        return;
      }
      if (!ready.available) {
        session.connectionState = "detached";
        session.waitingForDaemon = true;
        void this.webview?.postMessage({
          type: "detached",
          tabId: session.tabId,
          reason: t("warning.herdrDaemonOffline")
        });
        return;
      }
    }

    const decoder = new TextDecoder("utf-8");
    const kittyState: KittyMediaRewriteState = { remainder: "" };
    const batcher = new OutputBatcher((merged) => {
      if (session.seq === seq && this.sessions.has(session.tabId)) {
        void this.webview?.postMessage({
          type: "output",
          tabId: session.tabId,
          data: merged
        });
      }
    });
    session.decoder = decoder;
    session.kittyState = kittyState;
    session.batcher = batcher;

    try {
      const attached = await tracker.client.attach({
        terminal: session.address,
        cols: session.dims.cols,
        rows: session.dims.rows,
        history: 1000,
        resize_notifications: true
      });
      if (session.seq !== seq || !this.sessions.has(session.tabId)) {
        attached.close();
        return;
      }
      session.stream = attached;
      if (attached.meta.terminal.state === "live") {
        session.seenLive = true;
      }
      // Re-apply dims that changed while attach was in flight.
      attached.resize(session.dims.cols, session.dims.rows);
      session.connectionState = "connected";
      attached.focus(
        this.webviewFocused && this.surface.isSurfaceVisible() && this.activeTabId === session.tabId
      );
      void this.webview?.postMessage({ type: "connected", tabId: session.tabId });
      // Clear stale scrollback before hc's full history repaint on any (re-)attach path.
      void this.webview?.postMessage({
        type: "output",
        tabId: session.tabId,
        data: "\x1b[3J"
      });

      const flushPendingPrefill = (): void => {
        if (session.prefillTimer) {
          clearTimeout(session.prefillTimer);
          session.prefillTimer = undefined;
        }
        if (
          session.seq !== seq ||
          session.stream !== attached ||
          session.connectionState !== "connected" ||
          session.pendingPrefill.length === 0
        ) {
          return;
        }
        const queued = session.pendingPrefill.splice(0, session.pendingPrefill.length);
        for (const text of queued) {
          attached.writeData(formatTerminalPaste(text, session.bracketedPaste.enabled));
        }
      };

      const allowLocalFileMedia = !session.address.includes("/");
      let chunkQueue = Promise.resolve();

      attached.on("data", (chunk: Buffer) => {
        if (session.stream !== attached || session.seq !== seq) {
          return;
        }
        const text = decoder.decode(chunk, { stream: true });
        if (!text) {
          return;
        }
        session.bracketedPaste.feed(text);
        if (session.pendingPrefill.length > 0 && session.bracketedPaste.enabled) {
          flushPendingPrefill();
        }
        chunkQueue = chunkQueue
          .then(async () => {
            if (session.seq !== seq || !this.sessions.has(session.tabId)) {
              return;
            }
            const rewritten = allowLocalFileMedia
              ? await rewriteKittyFileMediaToDirect(text, kittyState)
              : text;
            if (rewritten && session.seq === seq && this.sessions.has(session.tabId)) {
              batcher.push(rewritten);
            }
          })
          .catch(() => undefined);
      });

      attached.on("close", (reason: string) => {
        if (session.stream !== attached || session.seq !== seq) {
          return;
        }
        if (session.prefillTimer) {
          clearTimeout(session.prefillTimer);
          session.prefillTimer = undefined;
        }
        session.stream = undefined;
        session.connectionState = "detached";
        const wasLive = session.seenLive;
        void (async () => {
          const action = await resolveHerdrRemoteCloseAction({
            reason,
            wasLive,
            daemonAvailable: tracker.isDaemonAvailable(),
            lookupTerminal: () =>
              tracker.client.getTerminal(session.address, HERDR_EXIT_CHECK_TIMEOUT_MS)
          });
          if (session.seq !== seq || !this.sessions.has(session.tabId)) {
            return;
          }
          if (action === "close") {
            this.closeSession(session.tabId, false);
            return;
          }
          const tail = decoder.decode();
          chunkQueue = chunkQueue
            .then(() => {
              if (session.seq !== seq || !this.sessions.has(session.tabId)) {
                return;
              }
              const remaining = kittyState.remainder ? `${kittyState.remainder}${tail}` : tail;
              kittyState.remainder = "";
              if (remaining) {
                batcher.push(remaining);
              }
              batcher.flush();
              void this.webview?.postMessage({
                type: "detached",
                tabId: session.tabId,
                reason
              });
            })
            .catch(() => undefined);
        })();
      });

      if (session.pendingPrefill.length > 0) {
        session.prefillTimer = setTimeout(() => {
          flushPendingPrefill();
        }, 80);
      }
    } catch (err) {
      if (session.seq !== seq || !this.sessions.has(session.tabId)) {
        return;
      }
      session.connectionState = "detached";
      const msg = err instanceof Error ? err.message : String(err);
      void this.webview?.postMessage({
        type: "detached",
        tabId: session.tabId,
        reason: msg
      });
    }
  }

  private startLocalSession(session: LocalPanelSession, isInitialStart: boolean): void {
    const seq = ++session.seq;
    this.teardownSession(session);
    if (!this.sessions.has(session.tabId)) {
      return;
    }

    const pty = spawnLocalPty({
      cwd: session.options.cwd,
      cols: session.dims.cols,
      rows: session.dims.rows
    });
    if (!pty) {
      void vscode.window.showWarningMessage(
        t("notification.herdrWebviewFallbackNative", "Local PTY backend unavailable")
      );
      this.closeSession(session.tabId, true);
      return;
    }

    const kittyState: KittyMediaRewriteState = { remainder: "" };
    const batcher = new OutputBatcher((merged) => {
      if (session.seq === seq && this.sessions.has(session.tabId) && !session.hibernated) {
        void this.webview?.postMessage({
          type: "output",
          tabId: session.tabId,
          data: merged
        });
      }
    });

    session.pty = pty;
    session.kittyState = kittyState;
    session.batcher = batcher;
    session.hibernated = false;
    session.replayBuffer = "";
    session.connectionState = "connected";
    void this.webview?.postMessage({ type: "connected", tabId: session.tabId });

    let commandSent = false;
    const sendStartupCommand = (): void => {
      if (commandSent || session.seq !== seq || session.pty !== pty) {
        return;
      }
      commandSent = true;
      if (session.commandTimer) {
        clearTimeout(session.commandTimer);
        session.commandTimer = undefined;
      }
      const cmd = session.options.command ? formatLocalAutoExitCommand(session.options.command) : "";
      if (cmd) {
        pty.write(`${cmd}\r`);
      }
      if (isInitialStart && session.options.initialText) {
        const text = session.options.initialText;
        session.initialTextTimer = setTimeout(() => {
          session.initialTextTimer = undefined;
          if (session.seq === seq && session.pty === pty) {
            pty.write(formatTerminalPaste(text, session.bracketedPaste.enabled));
          }
        }, 1200);
      }
    };

    let chunkQueue = Promise.resolve();

    pty.onData((text: string) => {
      if (session.seq !== seq || !text) {
        return;
      }
      session.bracketedPaste.feed(text);
      if (!commandSent && session.options.command) {
        sendStartupCommand();
      }
      chunkQueue = chunkQueue
        .then(async () => {
          if (session.seq !== seq || !this.sessions.has(session.tabId)) {
            return;
          }
          const rewritten = await rewriteKittyFileMediaToDirect(text, kittyState);
          if (rewritten && session.seq === seq && this.sessions.has(session.tabId)) {
            session.replayBuffer = appendReplayBuffer(session.replayBuffer, rewritten);
            if (!session.hibernated) {
              session.batcher?.push(rewritten);
            }
          }
        })
        .catch(() => undefined);
    });

    pty.onExit(({ spawnError }) => {
      if (session.seq !== seq) {
        return;
      }
      if (session.commandTimer) {
        clearTimeout(session.commandTimer);
        session.commandTimer = undefined;
      }
      if (session.initialTextTimer) {
        clearTimeout(session.initialTextTimer);
        session.initialTextTimer = undefined;
      }
      session.pty = undefined;
      session.connectionState = "detached";
      if (spawnError) {
        void vscode.window.showWarningMessage(
          t("notification.herdrWebviewFallbackNative", spawnError)
        );
        this.closeSession(session.tabId, true);
        return;
      }
      if (this.sessions.has(session.tabId)) {
        this.closeSession(session.tabId, false);
      }
    });

    if (session.options.command) {
      session.commandTimer = setTimeout(() => {
        sendStartupCommand();
      }, 150);
    }
  }
}

const PERSISTED_PANEL_HERDR_TABS_KEY = "agentResume.openHerdrPanelTabs.v1";

/** Bottom Panel WebviewView host (`terminalLocation === "panel"`). */
export class TerminalPanelViewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private workspaceState: vscode.Memento | undefined;
  private isDisposing = false;
  private pendingPreserveFocusReveal = false;
  private readonly host: MultiTabWebviewTerminalHost;

  constructor() {
    this.host = new MultiTabWebviewTerminalHost({
      persistHerdrState: false,
      closeContainerOnLastTab: false,
      defaultRows: 24,
      ensureSurfaceVisible: (preserveFocus) => {
        if (this.view) {
          this.view.show(preserveFocus === true);
          return;
        }
        if (preserveFocus === true) {
          this.pendingPreserveFocusReveal = true;
          return;
        }
        void vscode.commands.executeCommand(`${TERMINAL_PANEL_VIEW_ID}.focus`);
      },
      isSurfaceVisible: () => Boolean(this.view?.visible),
      onHerdrTabsChanged: (tabs) => {
        if (this.workspaceState && !this.isDisposing) {
          void this.workspaceState.update(PERSISTED_PANEL_HERDR_TABS_KEY, tabs);
        }
      },
      onHerdrInput: (address, data) => {
        onDidInputHerdrTerminalEmitter.fire({ address, data });
      },
      onHerdrActiveChanged: () => {
        refreshHerdrWindowState();
      }
    });
    registerHerdrWindowStateProvider(1, () => ({
      open: this.host.getOpenHerdrAddresses(),
      active: this.host.getActiveHerdrAddress()
    }));
  }

  setWorkspaceState(state: vscode.Memento | undefined): void {
    this.workspaceState = state;
    this.isDisposing = false;
  }

  restorePersistedHerdrTabs(
    tracker: HerdrSessionTracker,
    liveAddresses: Set<string>,
    createNativeFallback: (
      tracker: HerdrSessionTracker,
      address: string,
      title: string
    ) => () => void
  ): void {
    if (!this.workspaceState || this.isDisposing) {
      return;
    }
    const saved = this.workspaceState.get<Array<{ address: string; title: string }>>(
      PERSISTED_PANEL_HERDR_TABS_KEY
    );
    if (!saved?.length) {
      return;
    }
    const valid = saved.filter((item) => item?.address && liveAddresses.has(item.address));
    if (valid.length !== saved.length) {
      void this.workspaceState.update(PERSISTED_PANEL_HERDR_TABS_KEY, valid);
    }
    for (const item of valid) {
      if (!this.host.hasHerdr(item.address)) {
        const title = item.title || item.address;
        this.host.openHerdr(
          tracker,
          item.address,
          title,
          createNativeFallback(tracker, item.address, title),
          item === valid[0],
          false
        );
      }
    }
  }

  setExtensionContext(context: vscode.ExtensionContext | undefined): void {
    this.host.setExtensionContext(context);
  }

  setTracker(tracker: HerdrSessionTracker | undefined): void {
    this.host.setTracker(tracker);
  }

  setSessionPreviewHandler(
    handler: SessionPreviewHandler | undefined,
    fallbackResolver?: SessionFallbackResolver
  ): void {
    this.host.setSessionPreviewHandler(handler, fallbackResolver);
  }

  refreshPreviewAvailability(): void {
    this.host.refreshPreviewAvailability();
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    this.host.attachWebview(webviewView.webview);
    refreshHerdrWindowState();
    if (this.pendingPreserveFocusReveal) {
      this.pendingPreserveFocusReveal = false;
      webviewView.show(true);
    }
    webviewView.onDidChangeVisibility(() => {
      this.host.syncHerdrFocus();
      refreshHerdrWindowState();
    });
    webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.view = undefined;
        this.host.detachWebview(false);
        refreshHerdrWindowState();
      }
    });
  }

  hasHerdr(address: string): boolean {
    return this.host.hasHerdr(address);
  }

  revealHerdr(address: string, preserveFocus = false): boolean {
    return this.host.revealHerdr(address, preserveFocus);
  }

  closeHerdr(address: string): boolean {
    return this.host.closeHerdr(address);
  }

  closeFocusedSession(): boolean {
    return this.host.closeFocusedSession();
  }

  newFocusedSession(): boolean {
    return this.host.newFocusedSession();
  }

  isFocused(): boolean {
    return this.host.isFocused();
  }

  sendHerdrInput(address: string, text: string, preserveFocus = false): Promise<boolean> {
    return this.host.sendHerdrInput(address, text, preserveFocus);
  }

  openHerdr(
    tracker: HerdrSessionTracker,
    address: string,
    title: string,
    onFallbackToNative: () => void,
    activate = true,
    revealSurface = true,
    preserveFocus = false
  ): void {
    this.host.openHerdr(
      tracker,
      address,
      title,
      onFallbackToNative,
      activate,
      revealSurface,
      preserveFocus
    );
  }

  openLocal(options: OpenLocalWebviewTerminalOptions, behavior?: OpenLocalTerminalBehavior): void {
    this.host.openLocal(options, behavior);
  }

  openAcpTab(request: AcpWebviewTabRequest): void {
    this.host.openAcpTab(request);
  }

  snapshotTransferredTabs(): TransferredTerminalTab[] {
    return this.host.snapshotTransferredTabs();
  }

  closeTransferredTabs(tabs: TransferredTerminalTab[]): Promise<void> {
    return this.host.closeTransferredTabs(tabs);
  }

  showTransferredTabsSurface(): void {
    this.host.showSurface(false);
  }

  listLocalNoteTargets(): LocalWebviewNoteTarget[] {
    return this.host.listLocalNoteTargets();
  }

  disposeAll(): void {
    this.isDisposing = true;
    this.host.disposeAll();
  }
}

/** Singleton Multi-Tab Editor WebviewPanel host (`terminalLocation === "editorBeside"`). */
export class EditorWebviewTerminalHost {
  private panel: vscode.WebviewPanel | undefined;
  private extensionUri: vscode.Uri | undefined;
  private tracker: HerdrSessionTracker | undefined;
  private readonly host: MultiTabWebviewTerminalHost;

  constructor() {
    this.host = new MultiTabWebviewTerminalHost({
      persistHerdrState: true,
      closeContainerOnLastTab: true,
      defaultRows: 36,
      ensureSurfaceVisible: (preserveFocus) => {
        if (this.panel) {
          this.panel.reveal(undefined, preserveFocus === true);
          return;
        }
        this.createPanel({
          viewColumn: vscode.ViewColumn.Beside,
          preserveFocus: preserveFocus === true
        });
      },
      isSurfaceVisible: () => Boolean(this.panel?.visible && this.panel?.active),
      onLastTabClosed: () => {
        const panel = this.panel;
        this.panel = undefined;
        this.host.syncHerdrFocus();
        panel?.dispose();
        refreshHerdrWindowState();
      },
      onHerdrInput: (address, data) => {
        onDidInputHerdrTerminalEmitter.fire({ address, data });
      },
      onHerdrActiveChanged: () => {
        refreshHerdrWindowState();
      }
    });
    registerHerdrWindowStateProvider(0, () => ({
      open: this.host.getOpenHerdrAddresses(),
      active: this.host.getActiveHerdrAddress()
    }));
  }

  setExtensionContext(context: vscode.ExtensionContext | undefined): void {
    this.extensionUri = context?.extensionUri;
    this.host.setExtensionContext(context);
  }

  setTracker(tracker: HerdrSessionTracker | undefined): void {
    this.tracker = tracker;
    this.host.setTracker(tracker);
  }

  setSessionPreviewHandler(
    handler: SessionPreviewHandler | undefined,
    fallbackResolver?: SessionFallbackResolver
  ): void {
    this.host.setSessionPreviewHandler(handler, fallbackResolver);
  }

  refreshPreviewAvailability(): void {
    this.host.refreshPreviewAvailability();
  }

  hasHerdr(address: string): boolean {
    return this.host.hasHerdr(address);
  }

  revealHerdr(address: string, preserveFocus = false): boolean {
    return this.host.revealHerdr(address, preserveFocus);
  }

  closeHerdr(address: string): boolean {
    return this.host.closeHerdr(address);
  }

  closeFocusedSession(): boolean {
    return this.host.closeFocusedSession();
  }

  newFocusedSession(): boolean {
    return this.host.newFocusedSession();
  }

  isFocused(): boolean {
    return this.host.isFocused();
  }

  sendHerdrInput(address: string, text: string, preserveFocus = false): Promise<boolean> {
    return this.host.sendHerdrInput(address, text, preserveFocus);
  }

  openHerdr(
    tracker: HerdrSessionTracker,
    address: string,
    title: string,
    onFallbackToNative: () => void,
    activate = true,
    revealSurface = true,
    preserveFocus = false
  ): void {
    if (!this.extensionUri) {
      onFallbackToNative();
      return;
    }
    this.host.openHerdr(
      tracker,
      address,
      title,
      onFallbackToNative,
      activate,
      revealSurface,
      preserveFocus
    );
  }

  openLocal(options: OpenLocalWebviewTerminalOptions, behavior?: OpenLocalTerminalBehavior): void {
    if (!this.extensionUri) {
      options.onFallbackToNative();
      return;
    }
    this.host.openLocal(options, behavior);
  }

  openAcpTab(request: AcpWebviewTabRequest): void {
    this.host.openAcpTab(request);
  }

  snapshotTransferredTabs(): TransferredTerminalTab[] {
    return this.host.snapshotTransferredTabs();
  }

  closeTransferredTabs(tabs: TransferredTerminalTab[]): Promise<void> {
    return this.host.closeTransferredTabs(tabs);
  }

  showTransferredTabsSurface(): void {
    this.host.showSurface(true);
  }

  restorePanel(
    deserializedPanel: vscode.WebviewPanel,
    state: unknown,
    tracker: HerdrSessionTracker | undefined,
    createNativeFallback: (
      tracker: HerdrSessionTracker,
      address: string,
      title: string
    ) => () => void,
    options: { skipPersisted?: boolean } = {}
  ): void {
    if (options.skipPersisted) {
      deserializedPanel.dispose();
      return;
    }
    const resolvedTracker = tracker ?? this.tracker;
    const parsed = state as PersistedEditorState | undefined;
    const restoredTabs: Array<{ address: string; title: string }> = [];

    if (Array.isArray(parsed?.herdrTabs)) {
      for (const item of parsed.herdrTabs) {
        const address = typeof item?.address === "string" ? item.address.trim() : "";
        if (address) {
          const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : address;
          restoredTabs.push({ address, title });
        }
      }
    } else if (typeof parsed?.address === "string" && parsed.address.trim()) {
      const address = parsed.address.trim();
      const title = typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : address;
      restoredTabs.push({ address, title });
    }

    if (restoredTabs.length === 0 || !resolvedTracker || !this.extensionUri) {
      deserializedPanel.dispose();
      return;
    }

    const viewColumn = deserializedPanel.viewColumn ?? vscode.ViewColumn.Beside;
    const preserveFocus = !deserializedPanel.active;
    deserializedPanel.dispose();

    const activeId = typeof parsed?.activeTabId === "string" ? parsed.activeTabId : undefined;
    for (const item of restoredTabs) {
      const tabId = `herdr:${item.address}`;
      const isActive = activeId ? tabId === activeId : item === restoredTabs[0];
      this.host.openHerdr(
        resolvedTracker,
        item.address,
        item.title,
        createNativeFallback(resolvedTracker, item.address, item.title),
        isActive,
        false
      );
    }

    if (!this.panel) {
      this.createPanel({ viewColumn, preserveFocus });
    } else if (!preserveFocus) {
      this.panel.reveal(viewColumn, false);
    }
  }

  listLocalNoteTargets(): LocalWebviewNoteTarget[] {
    return this.host.listLocalNoteTargets();
  }

  disposeAll(): void {
    const panel = this.panel;
    this.panel = undefined;
    this.host.disposeAll();
    panel?.dispose();
  }

  private createPanel(showOptions: { viewColumn: vscode.ViewColumn; preserveFocus: boolean }): void {
    if (!this.extensionUri || this.panel) {
      return;
    }

    const config = readWebviewTerminalConfig();
    const fonts = resolveLocalTerminalFonts(config.fontFamily);
    const panel = vscode.window.createWebviewPanel(
      HERDR_WEBVIEW_VIEW_TYPE,
      "Agent Terminal",
      showOptions,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          ...acpWebviewResourceRoots(this.extensionUri),
          ...fonts.resourceRoots
        ]
      }
    );
    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, "resources", "icon.png");
    this.panel = panel;
    this.host.attachWebview(panel.webview, fonts.resourceRoots);

    refreshHerdrWindowState();

    panel.onDidChangeViewState(() => {
      this.host.syncHerdrFocus();
      refreshHerdrWindowState();
    });

    panel.onDidDispose(() => {
      if (this.panel === panel) {
        this.panel = undefined;
        this.host.detachWebview(true);
        refreshHerdrWindowState();
      }
    });
  }
}

export const terminalPanelViewProvider = new TerminalPanelViewProvider();
export const editorWebviewTerminalHost = new EditorWebviewTerminalHost();
