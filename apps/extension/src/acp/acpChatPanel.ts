import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  AcpHostSocketClient,
  AcpSessionHost,
  PROVIDER_LABELS,
  type AcpAgentCapabilitiesSummary,
  type AcpHostEvent,
  type AcpHostSnapshot,
  type AcpMode,
  type AcpPendingPermission,
  type AcpPermissionOutcome
} from "@agent-resume/acp-host";
import { expandHome } from "../history/pathUtils";
import { t } from "../i18n";
import { agentUriIconPath, buildWebviewAgentIconMap } from "../icons/agentIcons";
import type { AcpStatusTracker } from "../status/acpStatusTracker";
import { getAcpChatUiStrings } from "../webview/uiStrings";
import { autoApprovePermissions, loadAcpAgentLaunch } from "./config";
import { parseFileReference, resolveTargetFilePath, isPathInWorkspace } from "./fileNavigation";
import { ensureHerdrAcpHost } from "./herdrAcpHost";
import {
  getAcpRecord,
  IncomingAcpImage,
  loadAcpMessages,
  validateIncomingImages
} from "./store";
import {
  AcpAvailableCommand,
  AcpChatMessage,
  AcpConfigOption,
  AcpImageAttachment,
  AcpSessionRecord,
  AcpToolCallInfo,
  AcpToolCallStatus,
  AcpUsageInfo
} from "./types";

type WebviewImageAttachment = AcpImageAttachment & { previewUrl: string };

type WebviewChatMessage = Omit<AcpChatMessage, "images"> & {
  images?: WebviewImageAttachment[];
};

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
  close(): void;
}

export class AcpChatPanel {
  private readonly panel: vscode.WebviewPanel;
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

  constructor(
    private readonly context: vscode.ExtensionContext,
    record: AcpSessionRecord,
    private readonly reloadTree: () => Promise<void>,
    private readonly onDispose: () => void,
    options?: {
      initialPrompt?: string;
      existingPanel?: vscode.WebviewPanel;
      statusTracker?: AcpStatusTracker;
    }
  ) {
    this.initialPrompt = options?.initialPrompt?.trim() || undefined;
    this.statusTracker = options?.statusTracker;
    this.record = record;
    this.panelHome = expandHome(
      vscode.workspace.getConfiguration("agentResume").get<string>("panelHome", "~/.agent-resume-panel")
    );

    const localResourceRoots = [
      vscode.Uri.joinPath(context.extensionUri, "media"),
      vscode.Uri.joinPath(context.extensionUri, "resources"),
      vscode.Uri.joinPath(context.extensionUri, "vendor"),
      vscode.Uri.joinPath(context.extensionUri, "node_modules", "marked"),
      vscode.Uri.joinPath(context.extensionUri, "node_modules", "dompurify"),
      vscode.Uri.file(path.join(this.panelHome, "acp", "attachments"))
    ];

    if (options?.existingPanel) {
      this.panel = options.existingPanel;
      this.panel.title = this.title();
      this.panel.webview.options = {
        enableScripts: true,
        localResourceRoots
      };
    } else {
      this.panel = vscode.window.createWebviewPanel(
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

    this.panel.iconPath =
      agentUriIconPath(this.context.extensionUri, this.record.provider) ??
      vscode.Uri.joinPath(this.context.extensionUri, "resources", "agent-resume.svg");
    this.panel.webview.html = this.renderHtml();
    this.panel.webview.onDidReceiveMessage((message) => void this.handleMessage(message));
    this.panel.onDidChangeViewState((event) => {
      this.statusTracker?.setPanelActive(this.record.id, event.webviewPanel.active);
    });
    this.panel.onDidDispose(() => this.dispose());
    this.statusTracker?.registerPanel({
      chatId: this.record.id,
      title: this.record.title,
      provider: this.record.provider,
      projectPath: this.record.projectPath,
      acpSessionId: this.record.acpSessionId,
      panelVisible: this.panel.active
    });
    this.statusTrackerSub = this.statusTracker?.onDidChange(() => {
      this.syncPermissionStatusToWebview();
    });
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
    this.panel.reveal(vscode.ViewColumn.Beside);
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
    this.statusTrackerSub?.dispose();
    this.statusTrackerSub = undefined;
    this.statusTracker?.unregisterPanel(this.record.id);
    this.dismissActivePermissionQuickPick();
    this.hostBridge?.close();
    this.hostBridge = undefined;
    this.onDispose();
  }

  private async bootstrap(): Promise<void> {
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

      // Prefer attaching to (or launching) a persistent `arp-acp` host inside an `hc` terminal.
      const herdrEndpoint = await ensureHerdrAcpHost({
        extensionUri: this.context.extensionUri,
        record: this.record,
        panelHome: this.panelHome,
        cwd,
        launchConfig: loadAcpAgentLaunch(this.record.provider),
        autoApprove: autoApprovePermissions()
      });
      if (this.disposed) {
        return;
      }
      if (herdrEndpoint) {
        const attached = await this.attachToHerdrHost(herdrEndpoint.socketPath);
        if (attached) {
          this.isConnecting = false;
          if (!this.isRunning) {
            await this.sendInitialPromptIfNeeded();
          }
          return;
        }
      }

      if (this.disposed) {
        return;
      }

      // Fall back to an in-process `AcpSessionHost` sharing the exact same event & snapshot contract.
      await this.startInProcessHost(cwd);
    } catch (error) {
      this.isConnecting = false;
      const errorText = formatError(error);
      this.statusTracker?.setError(this.record.id, errorText);
      this.post({
        type: "error",
        message: `Failed to connect to ${PROVIDER_LABELS[this.record.provider] || this.record.provider} agent: ${errorText}`
      });
      this.post({ type: "status", status: "error", isRunning: false, isConnecting: false });
      await this.flushExternalStoreRefresh();
    }
  }

  private async startInProcessHost(cwd: string): Promise<void> {
    const host = new AcpSessionHost({
      panelHome: this.panelHome,
      chatId: this.record.id,
      provider: this.record.provider,
      projectPath: cwd,
      title: this.record.title,
      launchConfig: loadAcpAgentLaunch(this.record.provider),
      autoApprovePermissions: autoApprovePermissions(),
      clientName: "agent-resume-panel",
      useHc: false,
      recordSource: "acp",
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
        return;
      case "send":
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
        this.panel.viewColumn === vscode.ViewColumn.One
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
    this.panel.reveal();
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
    const iconMap = buildWebviewAgentIconMap(this.panel.webview, this.context.extensionUri);
    this.post({
      type: "init",
      init: {
        chatId: this.record.id,
        title: this.record.title,
        projectPath: this.record.projectPath,
        provider: this.record.provider,
        providerLabel: PROVIDER_LABELS[this.record.provider] || this.record.provider,
        agentIcon: iconMap[this.record.provider],
        acpSessionId: this.record.acpSessionId,
        modes: this.availableModes,
        modeId: this.currentModeId,
        configOptions: this.configOptions,
        commands: this.availableCommands,
        usage: this.usage,
        isRunning: this.isRunning,
        isConnecting: this.isConnecting,
        status: this.isConnecting ? "connecting" : this.isRunning ? "running" : "ready",
        imageUpload: this.capabilities?.imageUpload ?? this.hostImageUpload,
        capabilities: this.capabilities,
        uiStrings: getAcpChatUiStrings()
      }
    });
    this.panel.title = this.title();
  }

  private async attachToHerdrHost(socketPath: string): Promise<boolean> {
    const client = new AcpHostSocketClient(socketPath);
    try {
      const snapshot = await client.connect();
      if (this.disposed) {
        client.close();
        return false;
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
      return true;
    } catch {
      client.close();
      return false;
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
      previewUrl: this.panel.webview
        .asWebviewUri(vscode.Uri.file(path.join(this.panelHome, image.storagePath)))
        .toString()
    }));
    return enriched;
  }

  private title(): string {
    const mode = this.currentModeId ? ` · ${this.currentModeId}` : "";
    const providerLabel = PROVIDER_LABELS[this.record.provider] || this.record.provider;
    return `ACP ${providerLabel}${mode}: ${truncate(this.record.title, 28)}`;
  }

  private post(payload: unknown): Thenable<boolean> {
    return this.panel.webview.postMessage(payload);
  }

  private renderHtml(): string {
    const nonce = crypto.randomBytes(16).toString("base64");
    const markedUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "node_modules", "marked", "lib", "marked.umd.js")
    );
    const purifyUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "node_modules", "dompurify", "dist", "purify.min.js")
    );
    const katexCssUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "vendor", "katex.min.css")
    );
    const katexJsUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "vendor", "katex.min.js")
    );
    const hljsUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "vendor", "highlight.min.js")
    );
    const mermaidUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "vendor", "mermaid.min.js")
    );
    const chartUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "vendor", "chart.umd.min.js")
    );
    const panzoomUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "vendor", "panzoom.min.js")
    );
    const markdownScriptUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "acpMarkdown.js")
    );
    const artifactsScriptUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "acpArtifacts.js")
    );
    const scriptUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "acpChat.js")
    );
    const styleUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, "media", "acpChat.css")
    );
    const csp = [
      "default-src 'none'",
      `style-src ${this.panel.webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}' ${this.panel.webview.cspSource}`,
      `font-src ${this.panel.webview.cspSource} data:`,
      `img-src ${this.panel.webview.cspSource} https: data:`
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
  <div id="chat-workspace" class="chat-workspace">
    <div class="chat-pane">
      <header id="header">
        <div class="header-main">
          <img id="header-icon" class="header-icon" alt="" hidden>
          <div class="header-text">
            <div class="header-title-row">
              <div id="header-title">ACP Chat</div>
              <span id="status-pill" class="status-pill connecting">
                <span id="status-dot" class="status-dot connecting" aria-hidden="true"></span>
                <span id="status-label">connecting</span>
              </span>
            </div>
            <div id="header-meta"></div>
          </div>
        </div>
        <div class="header-actions">
          <span id="header-usage" class="header-usage" hidden></span>
          <button id="reconnect" class="icon-btn" type="button" title="Reconnect" aria-label="Reconnect">
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.5 2v4h-4l1.45-1.45A4.5 4.5 0 1 0 12.4 9.5h1.53A6 6 0 1 1 12 3.5L13.5 2z"/></svg>
          </button>
        </div>
      </header>
      <main id="messages" class="chat-messages">
        <div id="empty-state" class="empty-state" hidden></div>
        <div id="messages-inner" class="chat-thread"></div>
      </main>
      <button id="scroll-bottom" class="scroll-bottom-btn" type="button" hidden title="Scroll to bottom" aria-label="Scroll to bottom">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 12.2 2.8 7l1.06-1.06L7.25 9.33V2h1.5v7.33l3.39-3.39L13.2 7 8 12.2z"/></svg>
      </button>
      <footer id="composer" class="composer-wrap">
        <div id="composer-card" class="composer-card">
          <div id="slash-menu" class="slash-menu" hidden role="listbox"></div>
          <div id="pending-images" class="pending-images" hidden></div>
          <textarea id="input" rows="1" placeholder="Message the agent…" aria-label="Message"></textarea>
          <div class="composer-toolbar">
            <div class="composer-controls">
              <button id="attach" type="button" class="toolbar-icon-btn" hidden title="Attach image" aria-label="Attach image">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16.5 6v11.5a4 4 0 0 1-8 0V5a2.5 2.5 0 0 1 5 0v10.5a1 1 0 0 1-2 0V6h-1.5v9.5a2.5 2.5 0 0 0 5 0V5a4 4 0 0 0-8 0v12.5a5.5 5.5 0 0 0 11 0V6z"/></svg>
              </button>
              <input id="file-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden>
              <button id="slash-trigger" type="button" class="toolbar-icon-btn" hidden title="Slash commands" aria-label="Slash commands">/</button>
              <div id="config-controls" class="config-controls"></div>
            </div>
            <div class="composer-actions">
              <button id="send-stop" type="button" class="send-stop-btn" aria-label="Send" title="Send">
                <svg class="icon-send" viewBox="0 0 24 24" aria-hidden="true"><path d="M2.01 21 23 12 2.01 3 2 10l15 2-15 2z"/></svg>
                <svg class="icon-stop" viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/></svg>
              </button>
            </div>
          </div>
        </div>
      </footer>
    </div>
    <div id="artifact-resizer" class="artifact-resizer" hidden role="separator" aria-orientation="vertical"></div>
    <aside id="artifact-drawer" class="artifact-drawer" hidden aria-label="Artifact preview">
      <div class="artifact-drawer-header">
        <div class="artifact-drawer-title-wrap">
          <span id="artifact-drawer-badge" class="artifact-type-badge"></span>
          <select id="artifact-select" class="artifact-select" aria-label="Select artifact"></select>
        </div>
        <div class="artifact-drawer-controls">
          <div class="artifact-mode-group" role="group">
            <button id="artifact-mode-preview" type="button" class="artifact-btn active" data-mode="preview">Preview</button>
            <button id="artifact-mode-source" type="button" class="artifact-btn" data-mode="source">Source</button>
          </div>
          <div id="artifact-zoom-group" class="artifact-zoom-group">
            <button id="artifact-zoom-out" type="button" class="artifact-btn" title="Zoom out">−</button>
            <button id="artifact-zoom-reset" type="button" class="artifact-btn" title="Reset zoom">100%</button>
            <button id="artifact-zoom-in" type="button" class="artifact-btn" title="Zoom in">+</button>
          </div>
          <button id="artifact-copy" type="button" class="artifact-btn">Copy</button>
          <button id="artifact-export-svg" type="button" class="artifact-btn" hidden>SVG</button>
          <button id="artifact-export-png" type="button" class="artifact-btn">PNG</button>
          <button id="artifact-export-csv" type="button" class="artifact-btn" hidden>CSV</button>
          <button id="artifact-export-md" type="button" class="artifact-btn" hidden>MD</button>
          <button id="artifact-close" type="button" class="artifact-btn artifact-close-btn" title="Close" aria-label="Close">×</button>
        </div>
      </div>
      <div class="artifact-drawer-body">
        <div id="artifact-stage" class="artifact-stage"></div>
        <pre id="artifact-source" class="artifact-source" hidden><code id="artifact-source-code"></code></pre>
      </div>
    </aside>
  </div>
  <div id="image-lightbox" class="image-lightbox" hidden role="dialog" aria-modal="true">
    <img id="image-lightbox-img" alt="">
  </div>
  <script nonce="${nonce}" src="${markedUri}"></script>
  <script nonce="${nonce}" src="${purifyUri}"></script>
  <script nonce="${nonce}" src="${katexJsUri}"></script>
  <script nonce="${nonce}" src="${hljsUri}"></script>
  <script nonce="${nonce}" src="${mermaidUri}"></script>
  <script nonce="${nonce}" src="${chartUri}"></script>
  <script nonce="${nonce}" src="${panzoomUri}"></script>
  <script nonce="${nonce}" src="${markdownScriptUri}"></script>
  <script nonce="${nonce}" src="${artifactsScriptUri}"></script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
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
