import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  AcpHostSocketClient,
  AcpSessionHost,
  getProviderLabel,
  type AcpAgentCapabilitiesSummary,
  type AcpHostEvent,
  type AcpHostSnapshot,
  type AcpMcpServer,
  type AcpMode,
  type AcpPendingPermission,
  type AcpPermissionOutcome,
  type LongChatMemorySummary
} from "@agent-resume/acp-host";
import { expandHome } from "../history/pathUtils";
import { t } from "../i18n";
import { agentUriIconPath, buildWebviewAgentIconMap } from "../icons/agentIcons";
import type { AcpStatusTracker } from "../status/acpStatusTracker";
import { getAcpChatUiStrings } from "../webview/uiStrings";
import {
  getInstalledBundledMcpPath,
  resolveBundledMcpSource,
  resolveStableNodeCommand
} from "../mcp/configureMcpCommand";
import { assertAcpAgentCommandAvailable, autoApprovePermissions, loadAcpAgentLaunch } from "./config";
import type { AcpChatHostSurface, AcpWebviewChatMessage } from "./acpChatSurface";
import { acpWebviewAssetUris, acpWebviewResourceRoots } from "./acpWebviewAssets";
import { ACP_CHAT_MARKUP } from "./acpChatMarkup";
import { parseFileReference, resolveTargetFilePath, isPathInWorkspace } from "./fileNavigation";
import { ensureHerdrAcpHost, killHerdrAcpHost } from "./herdrAcpHost";
import {
  listDispatchTasks,
  readDispatchTask,
  sendDispatchTask,
  startDispatchBridge,
  stopDispatchTask,
  type DispatchBridgeHandle
} from "../dispatch/dispatchBridge";
import { listDispatchableProviders, listProjects, providerRegistry } from "@agent-resume/core/extension";
import { loadCatalogSettings } from "../catalog";
import { getHerdrSessionTracker, revealHerdrTerminalByAddress } from "../terminal/herdrTerminal";
import type { DispatchTask } from "@agent-resume/core/extension";
import {
  getAcpRecord,
  IncomingAcpImage,
  loadAcpMessages,
  validateIncomingImages
} from "./store";
import {
  AcpAgentLaunchConfig,
  AcpAvailableCommand,
  AcpChatMessage,
  AcpConfigOption,
  AcpImageAttachment,
  AcpSessionRecord,
  AcpToolCallInfo,
  AcpToolCallStatus,
  AcpUsageInfo
} from "./types";

type WebviewChatMessage = AcpWebviewChatMessage;

interface WebviewSendPayload {
  type: string;
  text?: string;
  images?: IncomingAcpImage[];
  modeId?: string;
  configId?: string;
  value?: string | boolean;
  valueType?: "select" | "boolean";
  source?: "configOption" | "mode" | "model";
  href?: string;
  path?: string;
  line?: number;
  endLine?: number;
  column?: number;
  filename?: string;
  encoding?: "utf8" | "base64";
  data?: string;
  action?: "read" | "send" | "stop" | "open" | "preview";
  taskId?: string;
  lines?: number;
}

interface AcpPanelHostBridge {
  readonly isRemote: boolean;
  sendMessage(text: string, images?: IncomingAcpImage[]): void;
  cancel(): void;
  setMode(modeId: string): void;
  setConfigOption(params: {
    configId: string;
    value: string | boolean;
    valueType?: "select" | "boolean";
    source?: "configOption" | "mode" | "model";
  }): void;
  resolvePermission(requestId: string, outcome: AcpPermissionOutcome): void;
  reconnect(): void;
  compact(): Promise<{ ok: boolean; error?: string }>;
  close(): void;
}

export class AcpChatPanel {
  private readonly surface: AcpChatHostSurface;
  private readonly panelHome: string;
  private record: AcpSessionRecord;
  private messages: AcpChatMessage[] = [];
  private hostBridge?: AcpPanelHostBridge;
  private hostImageUpload = false;
  private capabilities?: AcpAgentCapabilitiesSummary;
  private hostClosingGracefully = false;
  private activePermissionQuickPick?: {
    requestId: string;
    quickPick: vscode.QuickPick<vscode.QuickPickItem & { optionId: string }>;
  };
  private isRunning = false;
  private isConnecting = false;
  private availableModes: AcpMode[] = [];
  private currentModeId?: string;
  private configOptions: AcpConfigOption[] = [];
  private availableCommands: AcpAvailableCommand[] = [];
  private usage?: AcpUsageInfo;
  private longChatSummary?: LongChatMemorySummary;
  private readonly relayDeltaTextById = new Map<string, string>();
  private activeAcpSessionId?: string;
  private readonly initialPrompt?: string;
  private initialPromptSent = false;
  private pendingExternalStoreRefresh = false;
  private cwdFallbackNotice?: AcpChatMessage;
  private readonly statusTracker?: AcpStatusTracker;
  private statusTrackerSub?: { dispose(): void };
  private lastPermissionPending = false;
  private disposed = false;
  private dispatchPollTimer?: NodeJS.Timeout;
  private dispatchTrackerSub?: vscode.Disposable;
  private lastDispatchTasksJson = "";
  private dispatchTasks: DispatchTask[] = [];
  private dispatchPollSeq = 0;
  private dispatchAppliedSeq = 0;
  private dispatchBadge = "";
  private dispatchBridgeHandle?: DispatchBridgeHandle;

  constructor(
    private readonly context: vscode.ExtensionContext,
    record: AcpSessionRecord,
    private readonly reloadTree: () => Promise<void>,
    private readonly onDispose: () => void,
    options?: {
      initialPrompt?: string;
      existingPanel?: vscode.WebviewPanel;
      statusTracker?: AcpStatusTracker;
      surface?: AcpChatHostSurface;
    }
  ) {
    this.initialPrompt = options?.initialPrompt?.trim() || undefined;
    this.statusTracker = options?.statusTracker;
    this.record = record;
    this.panelHome = expandHome(
      vscode.workspace.getConfiguration("agentResume").get<string>("panelHome", "~/.agent-resume-panel")
    );

    if (options?.surface) {
      this.surface = options.surface;
    } else {
      const localResourceRoots = acpWebviewResourceRoots(context.extensionUri, this.panelHome);
      let panel: vscode.WebviewPanel;
      if (options?.existingPanel) {
        panel = options.existingPanel;
        panel.title = this.title();
        panel.webview.options = {
          enableScripts: true,
          localResourceRoots
        };
      } else {
        panel = vscode.window.createWebviewPanel(
          "agentResume.acpChatPanel",
          this.title(),
          vscode.ViewColumn.Beside,
          {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots
          }
        );
      }
      panel.iconPath =
        agentUriIconPath(this.context.extensionUri, this.record.provider) ??
        vscode.Uri.joinPath(this.context.extensionUri, "resources", "agent-resume.svg");
      panel.webview.html = this.renderHtml(panel.webview);
      this.surface = {
        kind: "panel",
        webview: panel.webview,
        get active() {
          return panel.active;
        },
        get viewColumn() {
          return panel.viewColumn;
        },
        postMessage: (payload) => panel.webview.postMessage(payload),
        reveal: () => panel.reveal(vscode.ViewColumn.Beside),
        setTitle: (title) => {
          panel.title = title;
        },
        onDidReceiveMessage: (listener) => panel.webview.onDidReceiveMessage(listener),
        onDidChangeActive: (listener) =>
          panel.onDidChangeViewState((event) => listener(event.webviewPanel.active)),
        onDidDispose: (listener) => panel.onDidDispose(() => listener())
      };
    }

    this.surface.onDidReceiveMessage((message) => void this.handleMessage(message as WebviewSendPayload));
    this.surface.onDidChangeActive((active) => {
      this.statusTracker?.setPanelActive(this.record.id, active);
      if (active && this.isLongChat()) {
        this.dispatchBridgeHandle?.touch();
      }
    });
    this.surface.onDidDispose(() => this.dispose());
    this.statusTracker?.registerPanel({
      chatId: this.record.id,
      title: this.record.title,
      provider: this.record.provider,
      projectPath: this.record.projectPath,
      acpSessionId: this.record.acpSessionId,
      panelVisible: this.surface.active
    });
    this.statusTrackerSub = this.statusTracker?.onDidChange(() => {
      this.syncPermissionStatusToWebview();
    });
    this.startDispatchPolling();
    void this.bootstrap();
  }

  private syncPermissionStatusToWebview(): void {
    const status = this.statusTracker?.resolveByChatId(this.record.id);
    const pending = status?.state === "needs_input";
    if (pending === this.lastPermissionPending) {
      return;
    }
    this.lastPermissionPending = pending;
    if (pending) {
      this.post({
        type: "status",
        status: "needs_input",
        detail: status?.detail,
        isRunning: this.isRunning,
        isConnecting: this.isConnecting
      });
    } else if (this.isRunning) {
      this.post({ type: "status", status: "running", isRunning: true, isConnecting: false });
    }
  }

  reveal(): void {
    this.surface.reveal();
  }

  refreshLocalizedUi(): void {
    this.postInit();
  }

  async refreshExternalStore(): Promise<void> {
    if (this.isRunning || this.isConnecting) {
      this.pendingExternalStoreRefresh = true;
      return;
    }
    await this.reloadExternalStore();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.relayDeltaTextById.clear();
    if (this.dispatchPollTimer) {
      clearInterval(this.dispatchPollTimer);
      this.dispatchPollTimer = undefined;
    }
    this.dispatchTrackerSub?.dispose();
    this.dispatchTrackerSub = undefined;
    this.statusTrackerSub?.dispose();
    this.statusTrackerSub = undefined;
    this.statusTracker?.unregisterPanel(this.record.id);
    this.dismissActivePermissionQuickPick();
    this.hostBridge?.close();
    this.hostBridge = undefined;
    if (this.dispatchBridgeHandle) {
      void this.dispatchBridgeHandle.close();
      this.dispatchBridgeHandle = undefined;
    }
    this.onDispose();
  }

  private async bootstrap(): Promise<void> {
    if (this.isLongChat() && !this.dispatchBridgeHandle) {
      await this.startDispatchBridge();
    }
    await this.reloadExternalStore();
    await this.ensureAgentSession();
    this.postInit();
  }

  private resolveWorkingDirectory(): { cwd: string; fallbackFrom?: string } {
    const configured = path.resolve(this.record.projectPath);
    if (isExistingDirectory(configured)) {
      return { cwd: configured };
    }

    const baseName = path.basename(configured);
    const folders = vscode.workspace.workspaceFolders ?? [];
    const matchingFolder = folders.find(
      (folder) => path.basename(folder.uri.fsPath) === baseName && isExistingDirectory(folder.uri.fsPath)
    );
    const firstValidFolder = folders.find((folder) => isExistingDirectory(folder.uri.fsPath));
    const fallback = matchingFolder?.uri.fsPath ?? firstValidFolder?.uri.fsPath ?? os.homedir();

    return {
      cwd: path.resolve(fallback),
      fallbackFrom: this.record.projectPath
    };
  }

  private async ensureAgentSession(): Promise<void> {
    if (this.isConnecting || this.disposed) {
      return;
    }

    this.isConnecting = true;
    this.statusTracker?.setConnecting(this.record.id);
    this.post({ type: "status", status: "connecting", isRunning: false, isConnecting: true });

    try {
      const { cwd, fallbackFrom } = this.resolveWorkingDirectory();
      this.cwdFallbackNotice = fallbackFrom
        ? {
            id: "system-cwd-fallback",
            role: "system",
            text: `Project directory not found (${fallbackFrom}). Using ${cwd} instead.`,
            timestamp: Date.now()
          }
        : undefined;

      this.dismissActivePermissionQuickPick();
      this.hostBridge?.close();
      this.hostBridge = undefined;

      const launchConfig = loadAcpAgentLaunch(this.record.provider, { dispatchOnly: this.isLongChat() });
      assertAcpAgentCommandAvailable(this.record.provider, launchConfig);

      const mcpServers = await this.resolveDispatchMcpServers();
      if (this.disposed) {
        return;
      }
      if (this.isLongChat() && mcpServers.length === 0) {
        throw new Error(
          "Long Chat requires the bundled agent-resume MCP server, but it was not found. Reinstall the extension or build packages/mcp."
        );
      }
      // Prefer attaching to (or launching) a persistent `arp-acp` host inside an `hc` terminal.
      const herdrParams = {
        extensionUri: this.context.extensionUri,
        record: this.record,
        panelHome: this.panelHome,
        cwd,
        launchConfig,
        autoApprove: autoApprovePermissions(),
        mcpServers
      };
      let herdrEndpoint = await ensureHerdrAcpHost(herdrParams);
      if (this.disposed) {
        return;
      }
      if (herdrEndpoint) {
        let attachStatus = await this.attachToHerdrHost(herdrEndpoint.socketPath);
        if (attachStatus === "incompatible" && !this.disposed) {
          const stopped = await killHerdrAcpHost(herdrEndpoint);
          if (!stopped) {
            throw new Error(
              "An existing Herdr ACP host for this Long Chat is incompatible with dispatch-only mode and could not be stopped. Close its Herdr terminal and reconnect."
            );
          }
          if (!this.disposed) {
            herdrEndpoint = await ensureHerdrAcpHost(herdrParams);
            if (herdrEndpoint && !this.disposed) {
              attachStatus = await this.attachToHerdrHost(herdrEndpoint.socketPath);
              if (attachStatus !== "attached") {
                throw new Error(
                  "The Herdr ACP host for this Long Chat did not accept dispatch-only configuration. Close its Herdr terminal and reconnect."
                );
              }
            }
          }
        }
        if (attachStatus === "attached") {
          this.isConnecting = false;
          if (!this.isRunning) {
            await this.sendInitialPromptIfNeeded();
          }
          return;
        }
        if (this.isLongChat() && !this.disposed) {
          // Never fall back to an in-process host while a Herdr host may still own this chatId.
          throw new Error(
            "Could not attach to the Herdr ACP host for this Long Chat. Close its Herdr terminal and reconnect."
          );
        }
      }

      if (this.disposed) {
        return;
      }

      // Fall back to an in-process `AcpSessionHost` sharing the exact same event & snapshot contract.
      await this.startInProcessHost(cwd, mcpServers, launchConfig);
    } catch (error) {
      this.isConnecting = false;
      const errorText = formatError(error);
      this.statusTracker?.setError(this.record.id, errorText);
      this.post({
        type: "error",
        message: `Failed to connect to ${getProviderLabel(this.record.provider)} agent: ${errorText}`
      });
      this.post({ type: "status", status: "error", isRunning: false, isConnecting: false });
      await this.flushExternalStoreRefresh();
    }
  }

  /**
   * Long Chat dispatchers get the panel MCP server attached per session with the chat id
   * in env, enabling the dispatch_* tools without registering it globally.
   */
  private async resolveDispatchMcpServers(): Promise<AcpMcpServer[]> {
    if (this.record.source !== "long-chat") {
      return [];
    }
    const installed = getInstalledBundledMcpPath(this.panelHome);
    const serverPath = fs.existsSync(installed)
      ? installed
      : resolveBundledMcpSource(this.context.extensionPath);
    if (!serverPath) {
      return [];
    }
    return [
      {
        name: "agent-resume-panel",
        command: await resolveStableNodeCommand(),
        args: [serverPath],
        env: [
          { name: "AGENT_RESUME_PANEL_HOME", value: this.panelHome },
          { name: "AGENT_RESUME_DISPATCH_CHAT_ID", value: this.record.id }
        ]
      }
    ];
  }

  private async startInProcessHost(
    cwd: string,
    mcpServers: AcpMcpServer[] = [],
    launchConfig: AcpAgentLaunchConfig
  ): Promise<void> {
    const host = new AcpSessionHost({
      panelHome: this.panelHome,
      chatId: this.record.id,
      provider: this.record.provider,
      projectPath: cwd,
      title: this.record.title,
      launchConfig,
      autoApprovePermissions: autoApprovePermissions(),
      clientName: "agent-resume-panel",
      useHc: false,
      recordSource: this.isLongChat() ? "long-chat" : "acp",
      mcpServers,
      onStderr: (text) => console.error(`[ACP ${this.record.provider}]`, text)
    });

    await host.prepare();
    if (this.disposed) {
      host.dispose();
      return;
    }

    const onEvent = (event: AcpHostEvent) => this.handleHostEvent(event);
    host.on("event", onEvent);

    this.hostBridge = {
      isRemote: false,
      sendMessage: (text, images) => {
        void host.sendMessage(text, images);
      },
      cancel: () => {
        void host.cancel();
      },
      setMode: (modeId) => {
        void host.setMode(modeId).catch((error) => {
          this.post({ type: "error", message: `Mode switch failed: ${formatError(error)}` });
        });
      },
      setConfigOption: (params) => {
        void host.setConfigOption(params).catch((error) => {
          this.post({ type: "error", message: `Config switch failed: ${formatError(error)}` });
        });
      },
      resolvePermission: (requestId, outcome) => {
        host.resolvePermission(requestId, outcome);
      },
      reconnect: () => {
        void host.reconnect();
      },
      compact: async () => {
        const compacted = await host.compactLongChat();
        return compacted
          ? { ok: true }
          : { ok: false, error: "Cannot compact Long Chat while the agent is busy." };
      },
      close: () => {
        host.off("event", onEvent);
        host.dispose();
      }
    };

    this.applyHostSnapshot(host.getSnapshot());
    void host.connectAgent();
  }

  private async reloadExternalStore(): Promise<void> {
    const latestRecord = await getAcpRecord(this.panelHome, this.record.id);
    if (latestRecord) {
      this.record = latestRecord;
    }
    this.messages = migrateLegacyToolMessages(await loadAcpMessages(this.panelHome, this.record.id));
    this.appendCwdFallbackNoticeIfMissing();
    this.postHistory();
    this.postInit();
  }

  private async flushExternalStoreRefresh(): Promise<void> {
    if (!this.pendingExternalStoreRefresh || this.isRunning || this.isConnecting) {
      return;
    }
    this.pendingExternalStoreRefresh = false;
    await this.reloadExternalStore();
  }

  private appendCwdFallbackNoticeIfMissing(): void {
    if (
      this.cwdFallbackNotice &&
      !this.messages.some((entry) => entry.id === this.cwdFallbackNotice!.id)
    ) {
      this.messages.push(this.cwdFallbackNotice);
    }
  }

  private async handleMessage(message: WebviewSendPayload): Promise<void> {
    switch (message.type) {
      case "ready":
        this.postInit();
        this.postHistory();
        if (this.availableCommands.length) {
          this.post({ type: "commands", commands: this.availableCommands });
        }
        if (this.usage) {
          this.post({ type: "usage", usage: this.usage });
        }
        if (this.longChatSummary) {
          this.post({ type: "longChat", longChat: this.longChatSummary });
        }
        if (this.isLongChat()) {
          void this.pollDispatchTasks();
          this.post({ type: "dispatchTasks", tasks: this.dispatchTasks });
          void this.postDispatchProjects();
        }
        return;
      case "dispatchAction":
        await this.handleDispatchAction(message);
        return;
      case "send":
        if (this.isLongChat()) {
          this.dispatchBridgeHandle?.touch();
        }
        await this.sendMessage(message.text ?? "", message.images ?? []);
        return;
      case "stop":
        this.hostBridge?.cancel();
        return;
      case "setMode":
        this.setMode(message.modeId ?? "");
        return;
      case "setConfigOption":
        this.setConfigOption(message);
        return;
      case "compact":
        if (this.isLongChat()) {
          if (!this.hostBridge) {
            this.post({ type: "error", message: "Agent is not connected." });
            return;
          }
          try {
            const result = await this.hostBridge?.compact();
            if (result && !result.ok) {
              this.post({ type: "error", message: result.error ?? "Long Chat compaction failed." });
            }
          } catch (error) {
            this.post({ type: "error", message: `Long Chat compaction failed: ${formatError(error)}` });
          }
        }
        return;
      case "reconnect":
        if (this.hostBridge) {
          this.hostBridge.reconnect();
          return;
        }
        await this.ensureAgentSession();
        this.postInit();
        return;
      case "openLink":
        if (message.href) {
          const fileRef = parseFileReference(message.href);
          if (fileRef) {
            await this.openFileReference(fileRef.rawPath, {
              line: fileRef.line,
              endLine: fileRef.endLine,
              column: fileRef.column
            });
          } else {
            await vscode.env.openExternal(vscode.Uri.parse(message.href));
          }
        }
        return;
      case "openFile":
        if (message.path) {
          await this.openFileReference(message.path, {
            line: message.line,
            endLine: message.endLine,
            column: message.column
          });
        }
        return;
      case "copyText":
        if (typeof message.text === "string") {
          await vscode.env.clipboard.writeText(message.text);
        }
        return;
      case "saveArtifact":
        if (typeof message.data === "string" && message.data.length > 0) {
          await this.saveArtifactFile(message.filename, message.data, message.encoding);
        }
        return;
    }
  }

  private isLongChat(): boolean {
    return this.record.source === "long-chat";
  }

  private async postDispatchProjects(): Promise<void> {
    const homeDir = path.resolve(os.homedir());
    const toDisplayPath = (rawPath: string): string => {
      const resolved = path.resolve(rawPath);
      if (resolved === homeDir) {
        return "~";
      }
      if (resolved.startsWith(`${homeDir}${path.sep}`)) {
        const rel = resolved.slice(homeDir.length + 1);
        return `~/${rel.split(path.sep).join("/")}`;
      }
      return rawPath;
    };
    const workspacePaths = (vscode.workspace.workspaceFolders ?? []).map((folder) =>
      path.resolve(folder.uri.fsPath)
    );
    const workspaceSet = new Set(workspacePaths);
    let projects: Array<{
      path: string;
      displayPath: string;
      name: string;
      isCurrentWorkspace?: boolean;
    }> = [];
    try {
      projects = (await listProjects(loadCatalogSettings().dbPath))
        .filter((project) => project.localPath && !project.pathMissing)
        .sort((a, b) => (b.lastSeenAtMs ?? 0) - (a.lastSeenAtMs ?? 0))
        .slice(0, 100)
        .map((project) => {
          const localPath = project.localPath as string;
          const resolved = path.resolve(localPath);
          return {
            path: localPath,
            displayPath: toDisplayPath(localPath),
            name: project.alias || path.basename(localPath),
            ...(workspaceSet.has(resolved) ? { isCurrentWorkspace: true } : {})
          };
        });
    } catch {
      projects = [];
    }
    const existingResolved = new Set(projects.map((p) => path.resolve(p.path)));
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const resolved = path.resolve(folder.uri.fsPath);
      if (!existingResolved.has(resolved)) {
        projects.unshift({
          path: folder.uri.fsPath,
          displayPath: toDisplayPath(folder.uri.fsPath),
          name: folder.name || path.basename(folder.uri.fsPath),
          isCurrentWorkspace: true
        });
      }
    }
    projects.sort((a, b) => Number(Boolean(b.isCurrentWorkspace)) - Number(Boolean(a.isCurrentWorkspace)));
    if (this.disposed) {
      return;
    }
    this.post({
      type: "dispatchProjects",
      projects
    });
  }

  private async startDispatchBridge(): Promise<void> {
    try {
      const handle = await startDispatchBridge({ panelHome: this.panelHome, chatId: this.record.id });
      if (this.disposed) {
        await handle.close();
        return;
      }
      this.dispatchBridgeHandle = handle;
    } catch (error) {
      this.post({
        type: "error",
        message: `Dispatch bridge unavailable: ${formatError(error)}`
      });
    }
  }

  private startDispatchPolling(): void {
    if (!this.isLongChat() || this.dispatchPollTimer || this.dispatchTrackerSub) {
      return;
    }
    void this.pollDispatchTasks(true);
    const tracker = getHerdrSessionTracker();
    if (tracker) {
      this.dispatchTrackerSub = tracker.onDidChange(() => {
        void this.pollDispatchTasks(false);
      });
    }
    // Check every 3s while any worker is still working (needed for agents like omp that don't emit
    // OSC 7501 status events), and relax to 15s when idle.
    let idleTicks = 0;
    this.dispatchPollTimer = setInterval(() => {
      const hasWorking = this.dispatchTasks.some((task) => task.status === "working");
      if (hasWorking) {
        idleTicks = 0;
        void this.pollDispatchTasks(false);
        return;
      }
      idleTicks += 1;
      if (idleTicks >= 5) {
        idleTicks = 0;
        void this.pollDispatchTasks(true);
      }
    }, 3_000);
    this.dispatchPollTimer.unref?.();
  }

  private async pollDispatchTasks(refresh = false): Promise<void> {
    if (this.disposed || !this.isLongChat()) {
      return;
    }
    const seq = ++this.dispatchPollSeq;
    let tasks: DispatchTask[];
    try {
      tasks = await listDispatchTasks(this.record.id, this.panelHome, { refresh });
    } catch (error) {
      console.error("[acp] dispatch task poll failed", error);
      return;
    }
    // Keep the newest applied snapshot; an older poll that resolves late must not roll the list back.
    if (this.disposed || seq <= this.dispatchAppliedSeq) {
      return;
    }
    this.dispatchAppliedSeq = seq;
    this.dispatchTasks = tasks;
    const serialized = JSON.stringify(tasks);
    if (serialized === this.lastDispatchTasksJson) {
      return;
    }
    this.lastDispatchTasksJson = serialized;
    this.post({ type: "dispatchTasks", tasks });
    const active = tasks.filter((task) => task.status === "working").length;
    const attention = tasks.filter((task) => task.status === "blocked" || task.status === "error").length;
    const badge = active || attention ? ` · ${active}${attention ? ` ⚠${attention}` : ""}` : "";
    this.dispatchBadge = badge;
    this.surface.setTitle(`${this.title()}${badge}`);
  }

  private async handleDispatchAction(message: WebviewSendPayload): Promise<void> {
    if (!this.isLongChat() || !message.taskId || !message.action) {
      return;
    }
    try {
      switch (message.action) {
        case "read": {
          const result = await readDispatchTask(
            this.record.id,
            message.taskId,
            message.lines,
            this.panelHome
          );
          this.post({ type: "dispatchScreen", ...result });
          break;
        }
        case "send": {
          const text = (message.text ?? "").trim();
          if (!text) {
            return;
          }
          await sendDispatchTask(this.record.id, message.taskId, text, this.panelHome);
          this.post({
            type: "dispatchNotice",
            taskId: message.taskId,
            key: "dispatchSent",
            text: t("webview.acpChat.dispatchSent")
          });
          break;
        }
        case "stop": {
          await stopDispatchTask(this.record.id, message.taskId, this.panelHome, "user");
          await this.pollDispatchTasks();
          break;
        }
        case "open": {
          let task = this.dispatchTasks.find((item) => item.taskId === message.taskId);
          if (!task) {
            await this.pollDispatchTasks(true);
            task = this.dispatchTasks.find((item) => item.taskId === message.taskId);
          }
          if (!task) {
            break;
          }
          if (task.terminalState === "live" && task.address) {
            const revealed = await revealHerdrTerminalByAddress(task.address);
            if (revealed) {
              break;
            }
          }
          if (task.sessionRef) {
            await vscode.commands.executeCommand("agentResume.openSession", {
              provider: task.sessionRef.provider,
              id: task.sessionRef.id,
              title: task.name || task.title || task.taskId,
              projectPath: task.projectPath,
              updatedAt: task.finishedAt || task.createdAt
            });
          } else if (task.address) {
            await revealHerdrTerminalByAddress(task.address);
          }
          break;
        }
        case "preview": {
          let task = this.dispatchTasks.find((item) => item.taskId === message.taskId);
          if (!task) {
            await this.pollDispatchTasks(true);
            task = this.dispatchTasks.find((item) => item.taskId === message.taskId);
          }
          if (task?.sessionRef) {
            await vscode.commands.executeCommand("agentResume.previewSession", {
              provider: task.sessionRef.provider,
              id: task.sessionRef.id,
              title: task.name || task.title || task.taskId,
              projectPath: task.projectPath,
              updatedAt: task.finishedAt || task.createdAt
            });
          }
          break;
        }
      }
    } catch (error) {
      this.post({
        type: "dispatchNotice",
        taskId: message.taskId,
        text: formatError(error),
        error: true
      });
    }
  }

  private async saveArtifactFile(
    rawFilename: string | undefined,
    data: string,
    encoding: "utf8" | "base64" = "utf8"
  ): Promise<void> {
    const safeName = (rawFilename || "artifact.svg")
      .replace(/[\\/:*?"<>|\r\n]+/g, "-")
      .replace(/^\.+/, "")
      .trim() || "artifact.svg";
    const ext = path.extname(safeName).replace(/^\./, "").toLowerCase();
    const baseDir =
      (this.record.projectPath && isExistingDirectory(this.record.projectPath)
        ? this.record.projectPath
        : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath) || os.homedir();
    const defaultUri = vscode.Uri.file(path.join(baseDir, safeName));
    const filters: Record<string, string[]> =
      ext === "png"
        ? { PNG: ["png"] }
        : ext === "svg"
          ? { SVG: ["svg"] }
          : ext === "md"
            ? { Markdown: ["md"] }
            : ext === "csv"
              ? { CSV: ["csv"] }
              : ext === "json"
                ? { JSON: ["json"] }
                : ext === "mmd"
                  ? { Mermaid: ["mmd"] }
                  : { Files: [ext || "txt"] };

    const target = await vscode.window.showSaveDialog({
      defaultUri,
      filters
    });
    if (!target) {
      return;
    }
    const content = encoding === "base64" ? Buffer.from(data, "base64") : Buffer.from(data, "utf8");
    await fs.promises.writeFile(target.fsPath, content);
  }

  private async openFileReference(
    filePath: string,
    position?: { line?: number; endLine?: number; column?: number }
  ): Promise<void> {
    try {
      const parsed = parseFileReference(filePath);
      const rawPath = parsed?.rawPath ?? filePath;
      const line = position?.line ?? parsed?.line;
      const endLine = position?.endLine ?? parsed?.endLine;
      const column = position?.column ?? parsed?.column;

      const { cwd } = this.resolveWorkingDirectory();
      const workspaceRoots = (vscode.workspace.workspaceFolders ?? []).map(
        (folder) => folder.uri.fsPath
      );
      const target = resolveTargetFilePath(rawPath, {
        sessionCwd: cwd,
        workspaceRoots
      });

      if (!target) {
        void vscode.window.showWarningMessage(`File not found: ${filePath}`);
        return;
      }

      const uri = vscode.Uri.file(target.resolvedPath);
      const inWorkspace = isPathInWorkspace(target.resolvedPath, workspaceRoots);

      if (!inWorkspace) {
        await vscode.commands.executeCommand("revealFileInOS", uri);
        return;
      }

      if (target.isDirectory) {
        await vscode.commands.executeCommand("revealInExplorer", uri);
        return;
      }

      const viewColumn =
        this.surface.viewColumn === vscode.ViewColumn.One
          ? vscode.ViewColumn.Beside
          : vscode.ViewColumn.One;

      try {
        const doc = await vscode.workspace.openTextDocument(uri);
        const maxLine = Math.max(0, doc.lineCount - 1);
        const startLine = Math.min(
          maxLine,
          Math.max(0, (typeof line === "number" ? line : 1) - 1)
        );
        const startCol = Math.max(0, (typeof column === "number" ? column : 1) - 1);
        const startPos = new vscode.Position(startLine, startCol);
        let selection: vscode.Range;

        if (typeof endLine === "number" && endLine > (line ?? 1)) {
          const clampedEndLine = Math.min(maxLine, Math.max(startLine, endLine - 1));
          const endCol = doc.lineAt(clampedEndLine).text.length;
          selection = new vscode.Range(startPos, new vscode.Position(clampedEndLine, endCol));
        } else {
          selection = new vscode.Range(startPos, startPos);
        }

        const editor = await vscode.window.showTextDocument(doc, {
          viewColumn,
          preview: false,
          selection,
          preserveFocus: false
        });
        editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      } catch {
        await vscode.commands.executeCommand("vscode.open", uri, {
          viewColumn,
          preview: false
        });
      }
    } catch (error) {
      this.post({ type: "error", message: `Failed to open ${filePath}: ${formatError(error)}` });
    }
  }

  private setMode(modeId: string): void {
    if (!this.hostBridge || !modeId || this.isRunning) {
      return;
    }
    this.hostBridge.setMode(modeId);
  }

  private setConfigOption(payload: WebviewSendPayload): void {
    const configId = payload.configId;
    if (!this.hostBridge || !configId || payload.value === undefined || this.isRunning) {
      return;
    }
    this.hostBridge.setConfigOption({
      configId,
      value: payload.value,
      valueType: payload.valueType === "boolean" ? "boolean" : "select",
      source: payload.source
    });
  }

  get noteDeliveryInfo(): {
    id: string;
    title: string;
    provider: string;
    projectPath: string;
  } {
    return {
      id: this.record.id,
      title: this.record.title,
      provider: this.record.provider,
      projectPath: this.record.projectPath
    };
  }

  async insertNoteReference(rawText: string): Promise<boolean> {
    const text = rawText.trim();
    if (!text || this.disposed) {
      return false;
    }
    this.surface.reveal();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        if (await this.post({ type: "insertDraft", text })) {
          return true;
        }
      } catch {
        // The panel may be disposed between the check and the post.
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 120));
    }
    return false;
  }

  private async sendInitialPromptIfNeeded(): Promise<void> {
    if (!this.initialPrompt || this.initialPromptSent || this.isRunning || this.isConnecting) {
      return;
    }
    this.initialPromptSent = true;
    await this.sendMessage(this.initialPrompt);
  }

  private async sendMessage(rawText: string, rawImages: IncomingAcpImage[] = []): Promise<void> {
    const text = rawText.trim();
    const images = rawImages.filter((image) => image.data);
    if (!this.hostBridge || (!text && !images.length) || this.isRunning || this.isConnecting) {
      return;
    }
    if (images.length) {
      const validationError = validateIncomingImages(images);
      if (validationError) {
        this.post({ type: "error", message: validationError });
        return;
      }
      const imageUploadEnabled = this.capabilities?.imageUpload ?? this.hostImageUpload;
      if (!imageUploadEnabled) {
        this.post({ type: "error", message: `${this.record.provider} does not support image uploads.` });
        return;
      }
    }
    this.hostBridge.sendMessage(text, images);
  }

  private postInit(): void {
    const iconMap = buildWebviewAgentIconMap(this.surface.webview, this.context.extensionUri);
    const dispatchAgents = this.isLongChat()
      ? listDispatchableProviders(providerRegistry).map((entry) => ({
          id: entry.id,
          label: entry.label,
          icon: iconMap[entry.id]
        }))
      : undefined;
    this.post({
      type: "init",
      init: {
        chatId: this.record.id,
        isLongChat: this.isLongChat(),
        ...(dispatchAgents ? { dispatchAgents } : {}),
        title: this.record.title,
        projectPath: this.record.projectPath,
        provider: this.record.provider,
        providerLabel: getProviderLabel(this.record.provider),
        agentIcon: iconMap[this.record.provider],
        acpSessionId: this.record.acpSessionId,
        modes: this.availableModes,
        modeId: this.currentModeId,
        configOptions: this.configOptions,
        commands: this.availableCommands,
        usage: this.usage,
        ...(this.longChatSummary ? { longChat: this.longChatSummary } : {}),
        isRunning: this.isRunning,
        isConnecting: this.isConnecting,
        status: this.isConnecting ? "connecting" : this.isRunning ? "running" : "ready",
        imageUpload: this.capabilities?.imageUpload ?? this.hostImageUpload,
        capabilities: this.capabilities,
        uiStrings: getAcpChatUiStrings()
      }
    });
    this.surface.setTitle(`${this.title()}${this.dispatchBadge}`);
  }

  private async attachToHerdrHost(
    socketPath: string
  ): Promise<"attached" | "incompatible" | "failed"> {
    const client = new AcpHostSocketClient(socketPath);
    try {
      const snapshot = await client.connect();
      if (this.disposed) {
        client.close();
        return "failed";
      }
      if (
        this.isLongChat() &&
        (!snapshot.mcpServerNames?.includes("agent-resume-panel") || snapshot.dispatchOnly !== true)
      ) {
        client.close();
        return "incompatible";
      }
      this.hostClosingGracefully = false;

      const bridge: AcpPanelHostBridge = {
        isRemote: true,
        sendMessage: (text, images) => client.sendMessage(text, images),
        cancel: () => client.cancel(),
        setMode: (modeId) => client.setMode(modeId),
        setConfigOption: (params) => client.setConfigOption(params),
        resolvePermission: (requestId, outcome) => client.resolvePermission(requestId, outcome),
        reconnect: () => client.reconnect(),
        compact: () => client.compact(),
        close: () => client.close()
      };
      this.hostBridge = bridge;

      this.applyHostSnapshot(snapshot);
      client.on("event", (event: AcpHostEvent) => this.handleHostEvent(event));
      client.on("close", () => {
        if (this.hostBridge !== bridge) {
          return;
        }
        const graceful = this.hostClosingGracefully;
        this.hostBridge = undefined;
        this.hostClosingGracefully = false;
        this.relayDeltaTextById.clear();
        this.isRunning = false;
        this.isConnecting = false;
        this.dismissActivePermissionQuickPick();
        if (graceful) {
          this.statusTracker?.setReady(this.record.id);
          this.post({ type: "status", status: "stopped", isRunning: false, isConnecting: false });
        } else {
          this.statusTracker?.setError(this.record.id, "Disconnected from Herdr ACP host");
          this.post({ type: "status", status: "error", isRunning: false, isConnecting: false });
        }
      });
      return "attached";
    } catch {
      client.close();
      return "failed";
    }
  }

  private applyHostSnapshot(snapshot: AcpHostSnapshot): void {
    this.record = snapshot.record;
    this.activeAcpSessionId = snapshot.record.acpSessionId;
    this.messages = migrateLegacyToolMessages(snapshot.messages);
    this.appendCwdFallbackNoticeIfMissing();
    this.availableModes = snapshot.modes;
    this.currentModeId = snapshot.modeId;
    this.configOptions = snapshot.configOptions;
    this.availableCommands = snapshot.commands;
    this.usage = snapshot.usage;
    this.longChatSummary = snapshot.longChat;
    this.isRunning = snapshot.isRunning;
    this.isConnecting = snapshot.isConnecting;
    this.hostImageUpload = snapshot.imageUpload;
    this.capabilities = snapshot.capabilities;

    if (this.activeAcpSessionId) {
      this.statusTracker?.bindAcpSession(this.record.id, this.activeAcpSessionId);
    }
    this.statusTracker?.updatePanelMeta(this.record.id, { title: this.record.title });
    if (snapshot.status === "error") {
      this.statusTracker?.setError(this.record.id, snapshot.statusDetail ?? "ACP host error");
    } else if (snapshot.isRunning) {
      this.statusTracker?.setTurnStarted(this.record.id);
    } else {
      this.statusTracker?.setReady(this.record.id);
    }

    this.postHistory();
    this.postInit();
    this.post({
      type: "status",
      status: snapshot.status,
      detail: snapshot.statusDetail,
      isRunning: snapshot.isRunning,
      isConnecting: snapshot.isConnecting
    });
    if (snapshot.commands.length) {
      this.post({ type: "commands", commands: snapshot.commands });
    }
    if (snapshot.usage) {
      this.post({ type: "usage", usage: snapshot.usage });
    }
    if (snapshot.longChat) {
      this.post({ type: "longChat", longChat: snapshot.longChat });
    }
    if (snapshot.pendingPermission) {
      this.presentPermissionPrompt(snapshot.pendingPermission);
    }
  }

  private handleHostEvent(event: AcpHostEvent): void {
    switch (event.type) {
      case "record":
        this.record = event.record;
        this.activeAcpSessionId = event.record.acpSessionId;
        if (this.activeAcpSessionId) {
          this.statusTracker?.bindAcpSession(this.record.id, this.activeAcpSessionId);
        }
        this.statusTracker?.updatePanelMeta(this.record.id, { title: this.record.title });
        this.postInit();
        void this.reloadTree();
        break;
      case "message": {
        const idx = this.messages.findIndex((m) => m.id === event.message.id);
        if (idx >= 0) {
          this.messages[idx] = event.message;
          this.post({ type: "messageUpdate", message: this.enrichMessageForWebview(event.message) });
        } else {
          this.messages.push(event.message);
          this.post({ type: "message", message: this.enrichMessageForWebview(event.message) });
        }
        break;
      }
      case "messageUpdate": {
        const idx = this.messages.findIndex((m) => m.id === event.message.id);
        if (idx >= 0) {
          this.messages[idx] = event.message;
        } else {
          this.messages.push(event.message);
        }
        this.post({ type: "messageUpdate", message: this.enrichMessageForWebview(event.message) });
        break;
      }
      case "messageRemove": {
        const idx = this.messages.findIndex((m) => m.id === event.id);
        if (idx >= 0) {
          this.messages.splice(idx, 1);
        }
        this.post({ type: "messageRemove", id: event.id });
        break;
      }
      case "assistantDelta": {
        // Host sends the full accumulated text per delta; convert to suffixes so the
        // webview never receives O(n²) bytes over the postMessage bridge. When the
        // prefix was rewritten (or cache evicted), send an explicit `text` overwrite
        // instead of `deltaText` so the webview replaces rather than appends.
        const ev = event as Extract<AcpHostEvent, { type: "assistantDelta" }> & { deltaText?: string };
        const id = ev.id;
        let deltaText = ev.deltaText;
        let fullText: string | undefined;
        if (typeof ev.text === "string") {
          const prev = this.relayDeltaTextById.get(id);
          if (prev !== undefined && ev.text.startsWith(prev)) {
            deltaText = ev.text.slice(prev.length);
          } else {
            deltaText = undefined;
            fullText = ev.text;
          }
          this.relayDeltaTextById.set(id, ev.text);
          if (this.relayDeltaTextById.size > 8) {
            const oldest = this.relayDeltaTextById.keys().next().value;
            if (oldest !== undefined && oldest !== id) {
              this.relayDeltaTextById.delete(oldest);
            }
          }
        }
        this.post({
          type: "assistantDelta",
          id,
          ...(fullText !== undefined ? { text: fullText } : deltaText ? { deltaText } : {}),
          ...(ev.thinking !== undefined ? { thinking: ev.thinking } : {}),
          ...(ev.toolCalls ? { toolCalls: ev.toolCalls } : {}),
          streaming: ev.streaming
        });
        break;
      }
      case "assistantDone": {
        this.relayDeltaTextById.delete(event.message.id);
        const idx = this.messages.findIndex((m) => m.id === event.message.id);
        if (idx >= 0) {
          this.messages[idx] = event.message;
        } else {
          this.messages.push(event.message);
        }
        this.post({
          type: "assistantDone",
          message: this.enrichMessageForWebview(event.message),
          streaming: false
        });
        void this.reloadTree();
        break;
      }
      case "status": {
        const wasRunning = this.isRunning;
        this.isRunning = event.isRunning;
        this.isConnecting = event.isConnecting;
        if (event.status === "connecting") {
          this.statusTracker?.setConnecting(this.record.id);
        } else if (event.status === "needs_input") {
          if (this.activeAcpSessionId) {
            this.statusTracker?.markPermissionPending(
              this.activeAcpSessionId,
              event.detail ?? "Permission required"
            );
          }
        } else if (event.status === "thinking" || event.status === "running") {
          if (this.activeAcpSessionId) {
            this.statusTracker?.clearPermissionPending(this.activeAcpSessionId);
          }
          if (!wasRunning) {
            this.statusTracker?.setTurnStarted(this.record.id);
          }
          if (event.phase || event.detail || event.progress) {
            this.statusTracker?.setTurnActivity(this.record.id, {
              ...(event.phase ? { phase: event.phase } : {}),
              ...(event.detail ? { detail: event.detail } : {}),
              ...(event.progress ? { progress: event.progress } : {})
            });
          }
        } else if (event.status === "ready") {
          if (this.activeAcpSessionId) {
            this.statusTracker?.clearPermissionPending(this.activeAcpSessionId);
          }
          if (wasRunning) {
            this.statusTracker?.setTurnCompleted(this.record.id, "end_turn");
          } else {
            this.statusTracker?.setReady(this.record.id);
          }
        } else if (event.status === "stopped") {
          if (this.activeAcpSessionId) {
            this.statusTracker?.clearPermissionPending(this.activeAcpSessionId);
          }
          if (wasRunning) {
            this.statusTracker?.setTurnCompleted(this.record.id, "cancelled");
          } else {
            this.statusTracker?.setReady(this.record.id);
          }
        } else if (event.status === "error") {
          this.statusTracker?.setError(this.record.id, event.detail ?? "ACP error");
        }
        this.post({
          type: "status",
          status: event.status,
          detail: event.detail,
          isRunning: event.isRunning,
          isConnecting: event.isConnecting
        });
        if (event.status === "ready" && !this.isConnecting && !this.isRunning) {
          void this.sendInitialPromptIfNeeded();
          void this.flushExternalStoreRefresh();
        } else if (!this.isConnecting && !this.isRunning) {
          void this.flushExternalStoreRefresh();
        }
        break;
      }
      case "commands":
        this.availableCommands = event.commands;
        this.post({ type: "commands", commands: event.commands });
        break;
      case "config":
        this.availableModes = event.modes;
        this.currentModeId = event.modeId;
        this.configOptions = event.configOptions;
        this.hostImageUpload = event.imageUpload;
        this.capabilities = event.capabilities;
        this.postInit();
        break;
      case "usage":
        this.usage = event.usage;
        this.post({ type: "usage", usage: event.usage });
        break;
      case "longChat":
        this.longChatSummary = event.longChat;
        this.post({ type: "longChat", longChat: event.longChat });
        break;
      case "permissionRequest":
        this.presentPermissionPrompt(event.permission);
        break;
      case "permissionResolved":
        if (this.activePermissionQuickPick?.requestId === event.requestId) {
          this.dismissActivePermissionQuickPick();
        }
        break;
      case "closing":
        this.hostClosingGracefully = true;
        break;
      case "error":
        this.post({ type: "error", message: event.message });
        break;
    }
  }

  private presentPermissionPrompt(permission: AcpPendingPermission): void {
    this.dismissActivePermissionQuickPick();
    const isRemote = this.hostBridge?.isRemote === true;
    const titleText = permission.title || t("quickpick.acpPermissionDefaultTitle");
    const quickPick = vscode.window.createQuickPick<vscode.QuickPickItem & { optionId: string }>();
    quickPick.title = t("quickpick.acpPermissionTitle", titleText);
    quickPick.placeholder = isRemote
      ? "Select an option (or approve in Herdr terminal)"
      : t("quickpick.acpPermissionPlaceHolder");
    quickPick.items = permission.options.map((option) => ({
      label: option.name,
      description: option.kind,
      optionId: option.optionId
    }));

    let settled = false;
    this.activePermissionQuickPick = { requestId: permission.requestId, quickPick };

    quickPick.onDidAccept(() => {
      if (settled) return;
      settled = true;
      const selected = quickPick.selectedItems[0];
      this.activePermissionQuickPick = undefined;
      quickPick.dispose();
      if (selected) {
        this.hostBridge?.resolvePermission(permission.requestId, {
          outcome: "selected",
          optionId: selected.optionId
        });
      } else {
        this.hostBridge?.resolvePermission(permission.requestId, { outcome: "cancelled" });
      }
    });

    quickPick.onDidHide(() => {
      if (settled) return;
      settled = true;
      if (this.activePermissionQuickPick?.requestId === permission.requestId) {
        this.activePermissionQuickPick = undefined;
      }
      quickPick.dispose();
      // In remote Herdr mode, dismissing QuickPick leaves approval open in the Herdr terminal;
      // in in-process mode there is no terminal UI, so cancel explicitly to avoid hanging.
      if (!isRemote) {
        this.hostBridge?.resolvePermission(permission.requestId, { outcome: "cancelled" });
      }
    });

    quickPick.show();
  }

  private dismissActivePermissionQuickPick(): void {
    if (!this.activePermissionQuickPick) {
      return;
    }
    const { quickPick } = this.activePermissionQuickPick;
    this.activePermissionQuickPick = undefined;
    quickPick.hide();
    quickPick.dispose();
  }

  private postHistory(): void {
    this.relayDeltaTextById.clear();
    this.post({
      type: "history",
      messages: this.messages.map((entry) => this.enrichMessageForWebview(entry))
    });
  }

  private enrichMessageForWebview(message: AcpChatMessage): WebviewChatMessage {
    const { images, ...rest } = message;
    const enriched: WebviewChatMessage = { ...rest };
    if (!images?.length) {
      return enriched;
    }

    enriched.images = images.map((image) => ({
      ...image,
      previewUrl: this.surface.webview
        .asWebviewUri(vscode.Uri.file(path.join(this.panelHome, image.storagePath)))
        .toString()
    }));
    return enriched;
  }

  private title(): string {
    const mode = this.currentModeId ? ` · ${this.currentModeId}` : "";
    if (this.isLongChat()) {
      const title = this.record.title && this.record.title !== "Long Chat" ? `: ${truncate(this.record.title, 28)}` : "";
      return `Long Chat${mode}${title}`;
    }
    const providerLabel = getProviderLabel(this.record.provider);
    return `ACP ${providerLabel}${mode}: ${truncate(this.record.title, 28)}`;
  }

  private post(payload: unknown): Thenable<boolean> {
    return this.surface.postMessage(payload);
  }

  private renderHtml(webview: vscode.Webview): string {
    const nonce = crypto.randomBytes(16).toString("base64");
    const assets = acpWebviewAssetUris(webview, this.context.extensionUri);
    const katexCssUri = assets.katexCss;
    const katexJsUri = assets.katexJs;
    const scriptUri = assets.chat;
    const styleUri = assets.style;
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}' ${webview.cspSource}`,
      `font-src ${webview.cspSource} data:`,
      `img-src ${webview.cspSource} https: data:`
    ].join("; ");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${katexCssUri}">
  <link rel="stylesheet" href="${styleUri}">
  <title>ACP Chat</title>
</head>
<body class="chat-shell">
  ${ACP_CHAT_MARKUP}
  <script nonce="${nonce}" src="${assets.marked}"></script>
  <script nonce="${nonce}" src="${assets.purify}"></script>
  <script nonce="${nonce}" src="${assets.katexJs}"></script>
  <script nonce="${nonce}" src="${assets.highlight}"></script>
  <script nonce="${nonce}" src="${assets.mermaid}"></script>
  <script nonce="${nonce}" src="${assets.chart}"></script>
  <script nonce="${nonce}" src="${assets.panzoom}"></script>
  <script nonce="${nonce}" src="${assets.markdown}"></script>
  <script nonce="${nonce}" src="${assets.artifacts}"></script>
  <script nonce="${nonce}" src="${assets.chat}"></script>
</body>
</html>`;
  }
}

function migrateLegacyToolMessages(messages: AcpChatMessage[]): AcpChatMessage[] {
  const result: AcpChatMessage[] = [];

  for (const message of messages) {
    if (message.role !== "tool") {
      result.push({
        ...message,
        toolCalls: message.toolCalls?.length ? [...message.toolCalls] : undefined
      });
      continue;
    }

    const info = legacyToolMessageToInfo(message);
    let attached = false;

    for (let index = result.length - 1; index >= 0; index -= 1) {
      if (result[index].role !== "assistant") {
        continue;
      }

      const assistant = result[index];
      const toolCalls = [...(assistant.toolCalls ?? [])];
      const existingIndex = toolCalls.findIndex((entry) => entry.toolCallId === info.toolCallId);
      if (existingIndex >= 0) {
        toolCalls[existingIndex] = mergeToolCallInfo(toolCalls[existingIndex], info);
      } else {
        toolCalls.push(info);
      }
      result[index] = { ...assistant, toolCalls };
      attached = true;
      break;
    }

    if (!attached) {
      result.push({
        id: crypto.randomUUID(),
        role: "assistant",
        text: "",
        timestamp: message.timestamp,
        toolCalls: [info]
      });
    }
  }

  return result;
}

function legacyToolMessageToInfo(message: AcpChatMessage): AcpToolCallInfo {
  const lines = message.text.split("\n");
  const firstLine = lines[0] ?? "Tool";
  const match = firstLine.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
  const title = match ? match[1].trim() : firstLine;
  const statusFromText = match?.[2];
  const contentText = lines.slice(1).join("\n").trim();
  const content = contentText ? [{ type: "text", text: contentText }] : undefined;

  return {
    toolCallId: message.toolCallId ?? message.id,
    title,
    kind: "other",
    status: normalizeToolStatus(message.status ?? statusFromText ?? "completed"),
    content
  };
}

function normalizeToolStatus(value: unknown): AcpToolCallStatus {
  if (value === "pending" || value === "in_progress" || value === "completed" || value === "failed") {
    return value;
  }
  return "in_progress";
}

function mergeToolCallInfo(existing: AcpToolCallInfo, incoming: AcpToolCallInfo): AcpToolCallInfo {
  return {
    toolCallId: incoming.toolCallId || existing.toolCallId,
    title: incoming.title || existing.title,
    kind: incoming.kind || existing.kind,
    status: incoming.status || existing.status,
    locations: incoming.locations ?? existing.locations,
    content: incoming.content ?? existing.content,
    rawInput: incoming.rawInput !== undefined ? incoming.rawInput : existing.rawInput,
    rawOutput: incoming.rawOutput !== undefined ? incoming.rawOutput : existing.rawOutput
  };
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength - 1)}…`;
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return Boolean(dirPath) && fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
