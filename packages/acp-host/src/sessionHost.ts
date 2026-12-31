import * as crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import type {
  RequestPermissionRequest,
  RequestPermissionResponse
} from "@agentclientprotocol/sdk" with { "resolution-mode": "import" };
import { getProviderLabel } from "./agentRegistry.js";
import {
  normalizeConfigOptionsArray,
  sortConfigOptions
} from "./configNormalization.js";
import { AcpAgentConnection, type AcpPromptBlock } from "./connection.js";
import { getHcTerminalId, setCurrentHcLabels } from "./hcLabels.js";
import {
  LONG_CHAT_SESSION_CHAR_LIMIT,
  LONG_CHAT_SESSION_TOKEN_BUDGET,
  assembleLongChatContext,
  appendLongChatFacts,
  appendSummaryNode,
  buildLongChatCompactCommand,
  buildLongChatRetrievalContext,
  createEmptyLongChatMemory,
  isLongChatCompactError,
  isLongChatCompactSkipped,
  loadLongChatMemory,
  saveLongChatMemory,
  selectUnsummarizedLongChatMessages,
  shouldCompactLongChat,
  shouldUpdateLongChatMemory,
  summarizeLongChatMessages,
  type LongChatMemory
} from "./longChatMemory.js";
import {
  appendAcpMessage,
  createAcpRecord,
  defaultPanelHome,
  getAcpRecord,
  loadAcpMessages,
  readAcpImageBase64,
  removeAcpMessage,
  saveAcpImageAttachments,
  updateAcpRecord,
  validateIncomingImages
} from "./store.js";
import {
  LONG_CHAT_PIPELINE_PROTOCOL_VERSION,
  type AcpAgentLaunchConfig,
  type AcpAgentProvider,
  type AcpAvailableCommand,
  type AcpChatMessage,
  type AcpConfigOption,
  type AcpHostEvent,
  type AcpHostSnapshot,
  type AcpHostStatus,
  type AcpMcpServer,
  type AcpMode,
  type AcpPendingPermission,
  type AcpPermissionOutcome,
  type AcpPlanEntry,
  type AcpSendOptions,
  type AcpSessionModes,
  type AcpSessionRecord,
  type AcpToolCallInfo,
  type AcpToolCallLocation,
  type AcpToolCallStatus,
  type AcpTurnPhase,
  type AcpUsageInfo,
  type IncomingAcpImage,
  type LongChatMemorySummary
} from "./types.js";

export interface AcpSessionHostOptions {
  panelHome?: string;
  chatId?: string;
  provider: AcpAgentProvider;
  projectPath: string;
  title?: string;
  launchConfig?: AcpAgentLaunchConfig;
  autoApprovePermissions?: boolean;
  socketPath?: string;
  clientName?: string;
  useHc?: boolean;
  recordSource?: string;
  mcpServers?: AcpMcpServer[];
  onStderr?: (text: string) => void;
}

export type SubmitMessageResult =
  | { accepted: true; persisted: Promise<void>; done: Promise<void> }
  | { accepted: false; reason: string };

interface PendingPermissionEntry {
  permission: AcpPendingPermission;
  resolve: (response: RequestPermissionResponse) => void;
}

interface ActiveTurn {
  readonly epoch: number;
  readonly assistantId: string;
  readonly pipelineId?: string;
  cancelled: boolean;
  streamingStarted: boolean;
  streamingText: string;
  streamingThinking: string;
  planMessageId?: string;
  finalized: boolean;
}

export class AcpSessionHost extends EventEmitter {
  readonly panelHome: string;
  readonly socketPath?: string;
  readonly terminalAddress?: string;

  private record!: AcpSessionRecord;
  private messages: AcpChatMessage[] = [];
  private connection?: AcpAgentConnection;
  private availableModes: AcpMode[] = [];
  private currentModeId?: string;
  private configOptions: AcpConfigOption[] = [];
  private availableCommands: AcpAvailableCommand[] = [];
  private usage?: AcpUsageInfo;
  private status: AcpHostStatus = "connecting";
  private statusDetail?: string;
  private isRunning = false;
  private isConnecting = false;
  private activeAcpSessionId?: string;
  private isReplayingLoadedHistory = false;
  private turnCounter = 0;
  private activeTurn?: ActiveTurn;
  private readonly cancelledToolCallOwners = new Map<string, string>();
  private planProgress?: number;
  private planProgressCounts?: { completed: number; total: number };
  private pendingPermission?: PendingPermissionEntry;
  private prepared = false;
  private disposed = false;
  private threadWriteQueue: Promise<void> = Promise.resolve();
  private longChatMemory?: LongChatMemory;
  private longChatPrimerPending = false;
  private sessionCharCount = 0;
  private sessionUsageBaseline?: number;
  private compactEpoch = 0;
  private compactInFlight?: Promise<boolean>;
  private compactCancelRequested = false;
  private compactFailureCount = 0;
  private compactBackoffUntil = 0;
  private longChatMemorySaveChain: Promise<void> = Promise.resolve();
  private compactCapture?: {
    text: string;
    usageUsed?: number;
    cancelled: boolean;
  };

  constructor(private readonly options: AcpSessionHostOptions) {
    super();
    this.panelHome = options.panelHome ?? defaultPanelHome();
    this.socketPath = options.socketPath;
    this.terminalAddress = options.useHc === true ? getHcTerminalId() : undefined;
  }

  getRecord(): AcpSessionRecord {
    return this.record;
  }

  getPlanProgress(): number | undefined {
    return this.planProgress;
  }

  getSnapshot(): AcpHostSnapshot {
    return {
      record: { ...this.record },
      messages: this.messages.map((m) => ({ ...m })),
      modes: [...this.availableModes],
      modeId: this.currentModeId,
      configOptions: [...this.configOptions],
      commands: [...this.availableCommands],
      usage: this.usage ? { ...this.usage } : undefined,
      longChat: this.getLongChatMemorySummary(),
      status: this.status,
      statusDetail: this.statusDetail,
      isRunning: this.isRunning,
      isConnecting: this.isConnecting,
      imageUpload: this.connection?.supportsImageUpload() ?? false,
      capabilities: this.connection?.getCapabilities(),
      pendingPermission: this.pendingPermission ? { ...this.pendingPermission.permission } : null,
      terminalAddress: this.terminalAddress,
      socketPath: this.socketPath,
      mcpServerNames: (this.options.mcpServers ?? []).map((server) => server.name),
      dispatchOnly: this.record.source === "long-chat",
      pipelineProtocolVersion:
        this.record.source === "long-chat" ? LONG_CHAT_PIPELINE_PROTOCOL_VERSION : undefined
    };
  }

  /**
   * Step 1: Load or create the session record on disk (<20ms) and publish initial `hc` labels.
   * Call this BEFORE binding the UDS server so clients can attach immediately while `connecting`.
   */
  async prepare(): Promise<void> {
    if (this.prepared) {
      return;
    }
    if (this.options.chatId) {
      const existing = await getAcpRecord(this.panelHome, this.options.chatId);
      if (existing) {
        this.record = existing;
        this.messages = await loadAcpMessages(this.panelHome, existing.id);
      } else {
        this.record = await createAcpRecord(
          this.panelHome,
          this.options.projectPath,
          this.options.provider,
          {
            id: this.options.chatId,
            title: this.options.title,
            source: this.options.recordSource ?? "acp-herdr"
          }
        );
      }
    } else {
      this.record = await createAcpRecord(
        this.panelHome,
        this.options.projectPath,
        this.options.provider,
        {
          title: this.options.title,
          source: this.options.recordSource ?? "acp-herdr"
        }
      );
    }
    if (this.record.source === "long-chat") {
      this.longChatMemory = await loadLongChatMemory(this.panelHome, this.record.id);
      if (!this.record.acpSessionId && this.hasLongChatMemory()) {
        this.longChatPrimerPending = true;
      }
    }
    this.prepared = true;
    await this.syncHcLabels();
  }

  /** Step 2: Spawn and handshake with the underlying ACP adapter. */
  async connectAgent(): Promise<void> {
    if (!this.prepared) {
      await this.prepare();
    }
    await this.ensureAgentSession();
  }

  /** Convenience helper that runs `prepare()` followed by `connectAgent()`. */
  async start(): Promise<void> {
    await this.prepare();
    await this.connectAgent();
  }

  async reconnect(): Promise<void> {
    await this.ensureAgentSession();
  }

  notifyClosing(reason: string): void {
    this.emitHostEvent({ type: "closing", reason });
  }

  private async syncHcLabels(): Promise<void> {
    if (!this.terminalAddress || !this.record) {
      return;
    }
    const labels: Record<string, string> = {
      "arp.acp.chat_id": this.record.id,
      "arp.acp.provider": this.record.provider,
      workspace: this.record.projectPath
    };
    if (this.socketPath) {
      labels["arp.acp.sock"] = this.socketPath;
    }
    if (this.record.acpSessionId) {
      labels["arp.acp.session_id"] = this.record.acpSessionId;
    }
    await setCurrentHcLabels(labels);
  }

  /**
   * Merge against the latest disk record before writing so external user edits
   * (such as renaming the chat in VS Code) are never clobbered by stale in-memory fields.
   */
  private async persistRecord(patch?: {
    autoTitle?: string;
    explicitTitle?: string;
    acpSessionId?: string;
    currentModeId?: string;
    incrementMessageCount?: number;
  }): Promise<void> {
    const latest = await getAcpRecord(this.panelHome, this.record.id);
    if (latest) {
      this.record = {
        ...latest,
        // Preserve in-memory acpSessionId / mode if disk doesn't have them yet.
        acpSessionId: latest.acpSessionId ?? this.record.acpSessionId,
        currentModeId: latest.currentModeId ?? this.record.currentModeId
      };
    }

    if (patch?.explicitTitle) {
      this.record.title = patch.explicitTitle;
    } else if (patch?.autoTitle && this.record.title === "New ACP Chat") {
      this.record.title = patch.autoTitle;
    }
    if (patch?.acpSessionId !== undefined) {
      this.record.acpSessionId = patch.acpSessionId;
    }
    if (patch?.currentModeId !== undefined) {
      this.record.currentModeId = patch.currentModeId;
    }
    if (patch?.incrementMessageCount) {
      this.record.messageCount = (this.record.messageCount ?? 0) + patch.incrementMessageCount;
    }
    this.record.updatedAt = Date.now();
    await updateAcpRecord(this.panelHome, this.record);
    this.emitHostEvent({ type: "record", record: { ...this.record } });
  }

  private emitHostEvent(event: AcpHostEvent): void {
    this.emit("event", event);
  }

  private setStatus(
    status: AcpHostStatus,
    extra?: { phase?: AcpTurnPhase; detail?: string; progress?: { completed: number; total: number } }
  ): void {
    this.status = status;
    this.statusDetail = extra?.detail;
    this.emitHostEvent({
      type: "status",
      status,
      ...(extra?.phase ? { phase: extra.phase } : {}),
      ...(extra?.detail ? { detail: extra.detail } : {}),
      ...(extra?.progress ?? this.planProgressCounts
        ? { progress: extra?.progress ?? this.planProgressCounts }
        : {}),
      isRunning: this.isRunning,
      isConnecting: this.isConnecting
    });
  }

  private emitConfig(): void {
    this.emitHostEvent({
      type: "config",
      modes: [...this.availableModes],
      modeId: this.currentModeId,
      configOptions: [...this.configOptions],
      imageUpload: this.connection?.supportsImageUpload() ?? false,
      capabilities: this.connection?.getCapabilities()
    });
  }

  private async ensureAgentSession(): Promise<void> {
    if (this.isConnecting || this.disposed) {
      return;
    }
    this.isConnecting = true;
    this.setStatus("connecting");

    try {
      const cwd = isExistingDirectory(this.record.projectPath)
        ? this.record.projectPath
        : isExistingDirectory(this.options.projectPath)
          ? this.options.projectPath
          : process.cwd();

      this.cancelledToolCallOwners.clear();
      this.connection?.dispose();
      this.connection = new AcpAgentConnection({
        provider: this.record.provider,
        projectPath: cwd,
        launchConfig: this.options.launchConfig,
        clientName: this.options.clientName,
        useHc: Boolean(this.terminalAddress),
        mcpServers: this.options.mcpServers,
        onPermissionRequest: (params) => this.handlePermissionRequest(params),
        onSessionUpdate: (payload) => {
          if (payload.sessionId === this.activeAcpSessionId) {
            this.handleSessionUpdate(payload.update);
          }
        },
        onStderr: this.options.onStderr
      });

      this.connection.setOnUnexpectedExit((detail) => {
        this.activeTurn = undefined;
        this.isRunning = false;
        this.cancelPendingPermission();
        this.emitHostEvent({
          type: "error",
          message: `${getProviderLabel(this.record.provider)} agent disconnected: ${detail}`
        });
        this.setStatus("error", { detail });
      });

      if (this.record.acpSessionId) {
        const previousSessionId = this.record.acpSessionId;
        this.activeAcpSessionId = previousSessionId;
        this.isReplayingLoadedHistory = false;
        try {
          const result = await this.connection.restoreSession(previousSessionId, cwd, {
            onBeforeRestoreMethod: (method) => {
              if (method === "load") {
                this.isReplayingLoadedHistory = true;
              }
            },
            onAfterRestoreMethod: () => {
              this.isReplayingLoadedHistory = false;
            }
          });
          this.applySessionConfig(result.modes, result.configOptions);
          if (result.sessionId !== previousSessionId) {
            this.activeAcpSessionId = result.sessionId;
            await this.persistRecord({
              acpSessionId: result.sessionId,
              currentModeId: this.currentModeId
            });
          }
          if (result.method === "new" && this.isLongChat()) {
            await this.resetLongChatSessionBudget();
            this.longChatPrimerPending = true;
          } else if (this.isLongChat()) {
            this.restoreLongChatSessionBudget();
          } else {
            this.sessionCharCount = 0;
            this.sessionUsageBaseline = undefined;
          }
        } finally {
          this.isReplayingLoadedHistory = false;
        }
      } else {
        const result = await this.connection.startSession(cwd);
        this.activeAcpSessionId = result.sessionId;
        this.applySessionConfig(result.modes, result.configOptions);
        if (this.isLongChat()) {
          await this.resetLongChatSessionBudget();
        } else {
          this.sessionCharCount = 0;
          this.sessionUsageBaseline = undefined;
        }
        await this.persistRecord({
          acpSessionId: result.sessionId,
          currentModeId: this.currentModeId
        });
        if (this.isLongChat()) {
          this.longChatPrimerPending = true;
        }
      }

      await this.syncHcLabels();
      this.emitConfig();
      this.isConnecting = false;
      this.setStatus("ready");
    } catch (error) {
      this.isConnecting = false;
      const errorText = formatError(error);
      this.emitHostEvent({
        type: "error",
        message: `Failed to connect to ${getProviderLabel(this.record.provider)} agent: ${errorText}`
      });
      this.setStatus("error", { detail: errorText });
    }
  }

  private handlePermissionRequest(
    params: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> {
    if (this.options.autoApprovePermissions) {
      const allow = params.options.find(
        (option) => option.kind === "allow_once" || option.kind === "allow_always"
      );
      if (allow) {
        return Promise.resolve({ outcome: { outcome: "selected", optionId: allow.optionId } });
      }
    }

    this.cancelPendingPermission();

    const requestId = crypto.randomUUID();
    const permission: AcpPendingPermission = {
      requestId,
      sessionId: params.sessionId,
      title: params.toolCall.title ?? "Permission required",
      options: params.options.map((o) => ({
        optionId: o.optionId,
        name: o.name,
        kind: o.kind
      }))
    };

    return new Promise<RequestPermissionResponse>((resolve) => {
      this.pendingPermission = { permission, resolve };
      this.setStatus("needs_input", { detail: permission.title });
      this.emitHostEvent({ type: "permissionRequest", permission });
    });
  }

  /**
   * Race-safe permission resolution: whichever UI (PTY TUI or attached Webview)
   * resolves first wins; the other side receives `permissionResolved`.
   */
  resolvePermission(requestId: string, outcome: AcpPermissionOutcome): boolean {
    const pending = this.pendingPermission;
    if (!pending || pending.permission.requestId !== requestId) {
      return false;
    }
    this.pendingPermission = undefined;
    pending.resolve({ outcome });
    this.emitHostEvent({ type: "permissionResolved", requestId, outcome });
    if (this.isRunning) {
      this.setStatus("running", { phase: "replying" });
    } else if (!this.isConnecting) {
      this.setStatus("ready");
    }
    return true;
  }

  private cancelPendingPermission(): void {
    const pending = this.pendingPermission;
    if (!pending) {
      return;
    }
    this.pendingPermission = undefined;
    const outcome: AcpPermissionOutcome = { outcome: "cancelled" };
    pending.resolve({ outcome });
    this.emitHostEvent({
      type: "permissionResolved",
      requestId: pending.permission.requestId,
      outcome
    });
  }

  /**
   * Synchronous gate + turn lock: claims `activeTurn` and `isRunning = true`
   * BEFORE the very first `await` so concurrent prompts can never overlap.
   */
  submitMessage(
    rawText: string,
    rawImages: IncomingAcpImage[] = [],
    options?: AcpSendOptions
  ): SubmitMessageResult {
    const text = rawText.trim();
    const contextPrefix = options?.contextPrefix?.trim() || undefined;
    const images = rawImages.filter((image) => image.data);
    if (!text && !images.length && !contextPrefix) {
      return { accepted: false, reason: "Message is empty." };
    }
    if (this.isConnecting) {
      return { accepted: false, reason: "Agent is still connecting." };
    }
    if (this.isRunning || this.activeTurn) {
      return { accepted: false, reason: "A turn is already in progress. Cancel it first." };
    }
    if (!this.connection || !this.activeAcpSessionId) {
      return { accepted: false, reason: "Agent is not connected." };
    }

    if (images.length) {
      const validationError = validateIncomingImages(images);
      if (validationError) {
        return { accepted: false, reason: validationError };
      }
      if (!this.connection.supportsImageUpload()) {
        return {
          accepted: false,
          reason: `${this.record.provider} does not support image uploads.`
        };
      }
    }

    // Claim turn synchronously before any await.
    const turn: ActiveTurn = {
      epoch: ++this.turnCounter,
      assistantId: crypto.randomUUID(),
      ...(options?.pipelineId ? { pipelineId: options.pipelineId } : {}),
      cancelled: false,
      streamingStarted: false,
      streamingText: "",
      streamingThinking: "",
      finalized: false
    };
    this.activeTurn = turn;
    this.isRunning = true;
    this.planProgress = undefined;
    this.planProgressCounts = undefined;

    let resolvePersisted!: () => void;
    let rejectPersisted!: (error: Error) => void;
    const persisted = new Promise<void>((resolve, reject) => {
      resolvePersisted = resolve;
      rejectPersisted = reject;
    });
    // Prevent unhandled rejections when callers ignore `persisted` (e.g. non-pipeline sends).
    persisted.catch(() => undefined);

    const done = this.executeTurn(
      turn,
      text,
      images,
      options,
      { resolve: resolvePersisted, reject: rejectPersisted }
    );
    return { accepted: true, persisted, done };
  }

  async sendMessage(
    rawText: string,
    rawImages: IncomingAcpImage[] = [],
    options?: AcpSendOptions
  ): Promise<boolean> {
    const result = this.submitMessage(rawText, rawImages, options);
    if (!result.accepted) {
      if (result.reason !== "Message is empty.") {
        this.emitHostEvent({ type: "error", message: result.reason });
      }
      return false;
    }
    await result.done;
    return true;
  }

  /**
   * Append-only message annotation (e.g. binding a user message to a pipeline after route selection).
   * Persists the full updated message row and broadcasts `messageUpdate`.
   */
  async annotateMessage(messageId: string, pipelineId: string): Promise<AcpChatMessage | undefined> {
    const idx = this.messages.findIndex((entry) => entry.id === messageId);
    if (idx < 0) {
      return undefined;
    }
    const existing = this.messages[idx];
    const trimmedPipelineId = pipelineId.trim();
    const updated: AcpChatMessage = trimmedPipelineId
      ? { ...existing, pipelineId: trimmedPipelineId }
      : { ...existing };
    if (!trimmedPipelineId) {
      delete updated.pipelineId;
    }
    this.messages[idx] = updated;
    await this.enqueueThreadWrite(() => appendAcpMessage(this.panelHome, this.record.id, updated));
    this.emitHostEvent({ type: "messageUpdate", message: updated });
    return updated;
  }

  private async executeTurn(
    turn: ActiveTurn,
    text: string,
    images: IncomingAcpImage[],
    options: AcpSendOptions | undefined,
    persistedGate: { resolve: () => void; reject: (error: Error) => void }
  ): Promise<void> {
    let hadErrorStatus = false;
    let persistedSettled = false;
    const markPersisted = (): void => {
      if (!persistedSettled) {
        persistedSettled = true;
        persistedGate.resolve();
      }
    };
    const failPersisted = (error: unknown): void => {
      if (!persistedSettled) {
        persistedSettled = true;
        persistedGate.reject(error instanceof Error ? error : new Error(String(error)));
      }
    };

    try {
      const messageId = crypto.randomUUID();
      const messageKind = options?.messageKind ?? "user";
      const suppressUserEcho = Boolean(options?.suppressUserEcho);
      const contextPrefix = options?.contextPrefix?.trim() || undefined;
      const pipelineId = options?.pipelineId?.trim() || undefined;
      const wakeupEventIds = options?.wakeupEventIds?.filter(Boolean);
      const savedImages =
        !suppressUserEcho && messageKind !== "pipeline_event" && images.length
          ? await saveAcpImageAttachments(this.panelHome, this.record.id, messageId, images)
          : undefined;

      // Guard if cancelled during attachment save.
      if (this.activeTurn !== turn || turn.cancelled) {
        failPersisted(new Error("Turn cancelled before persistence."));
        return;
      }

      if (suppressUserEcho) {
        markPersisted();
      } else if (messageKind === "pipeline_event") {
        const summaryText = truncate(text || "Pipeline update", 200);
        const systemMessage: AcpChatMessage = {
          id: messageId,
          role: "system",
          text: summaryText,
          timestamp: Date.now(),
          messageKind: "pipeline_event",
          ...(pipelineId ? { pipelineId } : {}),
          ...(wakeupEventIds?.length ? { wakeupEventIds } : {})
        };
        try {
          await this.enqueueThreadWrite(() => appendAcpMessage(this.panelHome, this.record.id, systemMessage));
        } catch (persistErr) {
          failPersisted(persistErr);
          hadErrorStatus = true;
          this.emitHostEvent({ type: "error", message: formatError(persistErr) });
          return;
        }
        this.messages.push(systemMessage);
        this.emitHostEvent({ type: "message", message: systemMessage });
        markPersisted();
      } else {
        const userMessage: AcpChatMessage = {
          id: messageId,
          role: "user",
          text,
          timestamp: Date.now(),
          images: savedImages,
          ...(pipelineId ? { pipelineId } : {})
        };

        try {
          await this.enqueueThreadWrite(() => appendAcpMessage(this.panelHome, this.record.id, userMessage));
        } catch (persistErr) {
          failPersisted(persistErr);
          hadErrorStatus = true;
          this.emitHostEvent({ type: "error", message: formatError(persistErr) });
          return;
        }
        this.messages.push(userMessage);
        this.emitHostEvent({ type: "message", message: userMessage });
        markPersisted();

        const titleSource = text || savedImages?.[0]?.fileName || "Image message";
        await this.persistRecord({
          autoTitle: truncate(titleSource, 48),
          incrementMessageCount: 1
        });
      }

      if (this.activeTurn !== turn || turn.cancelled || !this.connection || !this.activeAcpSessionId) {
        return;
      }

      this.setStatus("thinking", { phase: "thinking" });

      const blocks =
        messageKind === "pipeline_event"
          ? [{ type: "text" as const, text: contextPrefix || text }]
          : await this.buildPromptBlocks(text, savedImages);
      if (messageKind !== "pipeline_event" && contextPrefix) {
        blocks.unshift({ type: "text", text: contextPrefix });
      }
      const archivedForContext = this.messages.filter((entry) => entry.id !== messageId);
      const retrievalQuery = messageKind === "pipeline_event" ? contextPrefix || text : text;
      let primer: string | undefined;
      if (this.isLongChat() && this.longChatPrimerPending) {
        primer = this.buildLongChatPrimer(retrievalQuery, archivedForContext);
        this.longChatPrimerPending = false;
      }
      if (primer) {
        blocks.unshift({ type: "text", text: primer });
      } else if (this.isLongChat() && messageKind !== "pipeline_event") {
        const retrieval = this.buildLongChatRetrieval(retrievalQuery, this.archivedMessagesBeforeCurrentSession());
        if (retrieval) {
          blocks.unshift({ type: "text", text: retrieval });
        }
      }
      this.sessionCharCount += messageKind === "pipeline_event" ? (contextPrefix || text).length : text.length;
      const promptResult = await this.connection.prompt(this.activeAcpSessionId, blocks);

      // Critical epoch guard: if this turn was cancelled or superseded by a newer turn
      // while `connection.prompt()` was in flight, do NOT touch the newer turn's state.
      if (this.activeTurn !== turn || turn.cancelled) {
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 60));
      if (this.activeTurn !== turn || turn.cancelled) {
        return;
      }

      this.finalizeTurnAssistant(turn);
      const stopReason = promptResult?.stopReason;
      if (
        stopReason === "refusal" ||
        stopReason === "max_tokens" ||
        stopReason === "max_turn_requests"
      ) {
        hadErrorStatus = true;
        this.emitHostEvent({
          type: "error",
          message: `${getProviderLabel(this.record.provider)} stopped with reason: ${stopReason}`
        });
      } else if (!this.messages.some((entry) => entry.role === "assistant" && entry.id === turn.assistantId)) {
        this.emitHostEvent({
          type: "error",
          message: `${getProviderLabel(this.record.provider)} returned an empty response.`
        });
      }
      await this.persistRecord();
      if (this.activeTurn !== turn || turn.cancelled) {
        return;
      }
      await this.maybeUpdateLongChatMemory();
      if (this.activeTurn !== turn || turn.cancelled) {
        return;
      }
      await this.maybeCompactLongChat(turn);
      this.emitLongChatSummary();
    } catch (error) {
      failPersisted(error);
      if (this.activeTurn !== turn || turn.cancelled) {
        return;
      }
      hadErrorStatus = true;
      this.emitHostEvent({ type: "error", message: formatError(error) });
    } finally {
      failPersisted(new Error("Turn ended before persistence."));
      // Only clear running state if this turn is STILL the active turn.
      if (this.activeTurn === turn) {
        this.activeTurn = undefined;
        this.isRunning = false;
        this.cancelPendingPermission();
        if (!turn.cancelled) {
          this.setStatus(hadErrorStatus ? "error" : "ready");
        }
      }
    }
  }

  private isLongChat(): boolean {
    return this.record?.source === "long-chat";
  }

  private getLongChatMemorySummary(): LongChatMemorySummary | undefined {
    if (!this.isLongChat()) {
      return undefined;
    }
    const memory = this.longChatMemory;
    const sessionTokenGrowth =
      this.usage?.used !== undefined && this.sessionUsageBaseline !== undefined
        ? Math.max(0, this.usage.used - this.sessionUsageBaseline)
        : 0;
    return {
      compactCount: memory?.compactCount ?? 0,
      factsCount: memory?.facts.length ?? 0,
      summaryNodesCount: memory?.summaryNodes.length ?? 0,
      sessionTokenGrowth,
      sessionTokenBudget: LONG_CHAT_SESSION_TOKEN_BUDGET,
      sessionCharGrowth: this.sessionCharCount,
      sessionCharBudget: LONG_CHAT_SESSION_CHAR_LIMIT,
      isCompacting: Boolean(this.compactInFlight)
    };
  }

  private emitLongChatSummary(): void {
    const summary = this.getLongChatMemorySummary();
    if (summary) {
      this.emitHostEvent({ type: "longChat", longChat: summary });
    }
  }

  private currentSessionStartIndex(): number {
    const startId = this.longChatMemory?.currentSessionStartMessageId;
    if (!startId) {
      return -1;
    }
    return this.messages.findIndex((entry) => entry.id === startId);
  }

  private currentSessionCharCountFromMessages(): number {
    const startIndex = this.currentSessionStartIndex();
    const startId = this.longChatMemory?.currentSessionStartMessageId;
    const relevant =
      startId === undefined
        ? this.messages
        : startIndex >= 0
          ? this.messages.slice(startIndex + 1)
          : [];
    let count = 0;
    for (const message of relevant) {
      if (message.role === "user" || message.role === "assistant") {
        count += message.text.length;
      }
    }
    return count;
  }

  private archivedMessagesBeforeCurrentSession(): AcpChatMessage[] {
    const startId = this.longChatMemory?.currentSessionStartMessageId;
    if (!startId) {
      return [];
    }
    const startIndex = this.messages.findIndex((entry) => entry.id === startId);
    if (startIndex < 0) {
      return [];
    }
    return this.messages.slice(0, startIndex + 1);
  }

  private restoreLongChatSessionBudget(): void {
    this.sessionCharCount = this.currentSessionCharCountFromMessages();
    this.sessionUsageBaseline = this.longChatMemory?.sessionUsageBaseline;
  }

  /** Serialize Long Chat memory writes so concurrent saves never overwrite newer state. */
  private persistLongChatMemory(memory: LongChatMemory): Promise<void> {
    const next = this.longChatMemorySaveChain
      .catch(() => undefined)
      .then(() => saveLongChatMemory(this.panelHome, memory));
    this.longChatMemorySaveChain = next.catch(() => undefined);
    return next;
  }

  private async resetLongChatSessionBudget(): Promise<void> {
    this.sessionCharCount = 0;
    this.sessionUsageBaseline = undefined;
    if (!this.longChatMemory) {
      return;
    }
    const lastMessage = this.messages[this.messages.length - 1];
    this.longChatMemory.currentSessionStartMessageId = lastMessage?.id;
    this.longChatMemory.sessionUsageBaseline = undefined;
    this.longChatMemory.updatedAt = Date.now();
    try {
      await this.persistLongChatMemory(this.longChatMemory);
    } catch (error) {
      this.emitHostEvent({
        type: "error",
        message: `Long Chat memory update failed: ${formatError(error)}`
      });
    }
  }

  private hasLongChatMemory(): boolean {
    return Boolean(
      this.longChatMemory &&
        (this.longChatMemory.summaryNodes.length > 0 ||
          this.longChatMemory.facts.length > 0 ||
          this.longChatMemory.compactCount > 0)
    );
  }

  private buildLongChatPrimer(query = "", archivedMessages = this.messages): string | undefined {
    if (!this.isLongChat() || !this.longChatMemory || !this.hasLongChatMemory()) {
      return undefined;
    }
    return assembleLongChatContext({
      memory: this.longChatMemory,
      archivedMessages,
      query
    });
  }

  private buildLongChatRetrieval(query: string, archivedMessages = this.messages): string | undefined {
    if (!this.isLongChat() || !this.longChatMemory || !query.trim()) {
      return undefined;
    }
    return buildLongChatRetrievalContext({
      memory: this.longChatMemory,
      archivedMessages,
      query
    });
  }

  private async flushLongChatMemory(memory: LongChatMemory): Promise<void> {
    const pendingMessages = selectUnsummarizedLongChatMessages(memory, this.messages);
    const now = Date.now();
    if (pendingMessages.length) {
      const summary = summarizeLongChatMessages(pendingMessages);
      if (summary) {
        appendSummaryNode(memory, summary, pendingMessages.length, now);
      }
      appendLongChatFacts(memory, pendingMessages, now);
      memory.lastSummarizedMessageId = pendingMessages[pendingMessages.length - 1].id;
    }
    memory.updatedAt = now;
    this.longChatMemory = memory;
    await this.persistLongChatMemory(memory);
    this.emitLongChatSummary();
  }

  private async maybeUpdateLongChatMemory(): Promise<void> {
    if (!this.isLongChat() || !this.connection || !this.activeAcpSessionId) {
      return;
    }
    const memory = this.longChatMemory ?? createEmptyLongChatMemory(this.record.id);
    const pending = selectUnsummarizedLongChatMessages(memory, this.messages);
    if (!shouldUpdateLongChatMemory(pending)) {
      return;
    }
    try {
      await this.flushLongChatMemory(memory);
    } catch (error) {
      this.emitHostEvent({
        type: "error",
        message: `Long Chat memory update failed: ${formatError(error)}`
      });
    }
  }

  /** Trigger an in-place `/compact` on the single Long Chat `omp` session. */
  async compactLongChat(): Promise<boolean> {
    if (
      !this.isLongChat() ||
      !this.connection ||
      !this.activeAcpSessionId ||
      this.isRunning ||
      this.activeTurn ||
      this.isConnecting ||
      this.compactInFlight
    ) {
      return false;
    }
    const epoch = ++this.compactEpoch;
    this.isRunning = true;
    this.compactCancelRequested = false;
    this.setStatus("running", { phase: "thinking", detail: "Compacting context…" });
    let hadErrorStatus = false;
    let wasCancelled = false;
    const task = this.runLongChatCompaction("manual", undefined, epoch);
    this.compactInFlight = task;
    this.emitLongChatSummary();
    try {
      return await task;
    } catch (error) {
      wasCancelled = this.compactCancelRequested || this.compactEpoch !== epoch;
      if (!wasCancelled) {
        hadErrorStatus = true;
      }
      throw error;
    } finally {
      if (this.compactInFlight === task) {
        this.compactInFlight = undefined;
      }
      const stillOwnsRun = this.compactEpoch === epoch && !this.activeTurn;
      if (stillOwnsRun) {
        this.compactCancelRequested = false;
        this.isRunning = false;
        if (!this.disposed && !wasCancelled && this.status !== "stopped") {
          this.setStatus(hadErrorStatus ? "error" : "ready");
        }
      }
      this.emitLongChatSummary();
    }
  }

  private async maybeCompactLongChat(turn: ActiveTurn): Promise<void> {
    if (
      !this.isLongChat() ||
      !this.connection ||
      !this.activeAcpSessionId ||
      this.activeTurn !== turn ||
      turn.cancelled ||
      !this.isRunning
    ) {
      return;
    }
    const usageGrowthTokens =
      this.usage?.used !== undefined && this.sessionUsageBaseline !== undefined
        ? Math.max(0, this.usage.used - this.sessionUsageBaseline)
        : undefined;
    if (
      !shouldCompactLongChat({
        sessionCharCount: this.sessionCharCount,
        usageGrowthTokens
      })
    ) {
      return;
    }
    if (Date.now() < this.compactBackoffUntil) {
      return;
    }
    if (this.compactInFlight) {
      await this.compactInFlight;
      return;
    }
    const epoch = ++this.compactEpoch;
    this.compactCancelRequested = false;
    this.setStatus("running", { phase: "thinking", detail: "Compacting context…" });
    const task = this.runLongChatCompaction("auto", turn, epoch).finally(() => {
      if (this.compactInFlight === task) {
        this.compactInFlight = undefined;
      }
      if (this.compactEpoch === epoch) {
        this.compactCancelRequested = false;
      }
      this.emitLongChatSummary();
    });
    this.compactInFlight = task;
    this.emitLongChatSummary();
    try {
      await task;
    } catch (error) {
      if (this.activeTurn !== turn || turn.cancelled) {
        return;
      }
      this.compactFailureCount += 1;
      this.compactBackoffUntil = Date.now() + Math.min(30 * 60_000, 60_000 * 2 ** (this.compactFailureCount - 1));
      // Surface the first failure in a streak; subsequent attempts stay quiet until backoff elapses.
      if (this.compactFailureCount === 1) {
        this.emitHostEvent({
          type: "error",
          message: `Long Chat compaction failed: ${formatError(error)}`
        });
      }
    }
  }

  private async runLongChatCompaction(
    mode: "auto" | "manual",
    turn?: ActiveTurn,
    epoch = this.compactEpoch
  ): Promise<boolean> {
    if (!this.isLongChat() || !this.connection || !this.activeAcpSessionId) {
      throw new Error("Long Chat session is not connected.");
    }
    const isAborted = (): boolean =>
      this.disposed ||
      this.compactEpoch !== epoch ||
      this.compactCancelRequested ||
      (mode === "manual" && Boolean(this.activeTurn)) ||
      (mode === "auto" && (!this.isRunning || (turn !== undefined && (this.activeTurn !== turn || turn.cancelled))));
    if (isAborted()) {
      return false;
    }

    const memory = this.longChatMemory ?? createEmptyLongChatMemory(this.record.id);
    const pendingMessages = selectUnsummarizedLongChatMessages(memory, this.messages);
    if (!pendingMessages.length && !memory.summaryNodes.length && !memory.facts.length) {
      if (mode === "manual") {
        throw new Error("Long Chat has no messages to compact.");
      }
      return false;
    }
    await this.flushLongChatMemory(memory);
    if (isAborted()) {
      return false;
    }

    const preCompactUsage = this.usage?.used;
    const capture = { text: "", usageUsed: undefined as number | undefined, cancelled: false };
    this.compactCapture = capture;
    let promptResult: { stopReason?: string } | undefined;
    try {
      promptResult = await this.connection.prompt(this.activeAcpSessionId, [
        { type: "text", text: buildLongChatCompactCommand() }
      ]);
      if (!capture.cancelled && !isAborted()) {
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
    } catch (error) {
      if (capture.cancelled || isAborted()) {
        return false;
      }
      throw error;
    } finally {
      if (this.compactCapture === capture) {
        this.compactCapture = undefined;
      }
    }

    if (capture.cancelled || isAborted()) {
      return false;
    }

    const replyText = capture.text.trim();
    if (isLongChatCompactSkipped(replyText)) {
      this.compactFailureCount = 0;
      this.compactBackoffUntil = 0;
      // Back off the auto-compact budget so we don't re-trigger `/compact` on every turn.
      this.sessionCharCount = 0;
      this.sessionUsageBaseline = capture.usageUsed ?? this.usage?.used;
      memory.sessionUsageBaseline = this.sessionUsageBaseline;
      memory.updatedAt = Date.now();
      this.longChatMemory = memory;
      await this.persistLongChatMemory(memory);
      if (mode === "manual") {
        throw new Error(replyText || "Nothing to compact (session too small).");
      }
      return false;
    }

    const stopReason = promptResult?.stopReason;
    if (stopReason && stopReason !== "end_turn") {
      throw new Error(`Compaction stopped with reason: ${stopReason}`);
    }
    if (isLongChatCompactError(replyText)) {
      throw new Error(replyText);
    }
    // Cumulative-usage agents never show a drop; compaction still counts and only the notice carries the detail.
    const usageDidNotDrop =
      preCompactUsage !== undefined &&
      preCompactUsage > 0 &&
      capture.usageUsed !== undefined &&
      capture.usageUsed >= preCompactUsage;

    this.compactFailureCount = 0;
    this.compactBackoffUntil = 0;
    this.sessionCharCount = 0;
    this.sessionUsageBaseline = capture.usageUsed;

    memory.compactCount += 1;
    memory.currentSessionStartMessageId = this.messages[this.messages.length - 1]?.id;
    memory.sessionUsageBaseline = this.sessionUsageBaseline;
    memory.updatedAt = Date.now();
    this.longChatMemory = memory;
    await this.persistLongChatMemory(memory);
    this.emitLongChatSummary();

    const firstLine = replyText.split(/\r?\n/, 1)[0]?.trim() ?? "";
    const detail = usageDidNotDrop
      ? `: reported token usage did not drop (${preCompactUsage} -> ${capture.usageUsed}); the agent may report cumulative usage`
      : firstLine && firstLine.length <= 160
        ? `: ${firstLine}`
        : ".";
    const notice: AcpChatMessage = {
      id: crypto.randomUUID(),
      role: "system",
      text: `Long Chat context compacted (#${memory.compactCount})${detail}`,
      timestamp: Date.now()
    };
    this.messages.push(notice);
    await this.enqueueThreadWrite(() => appendAcpMessage(this.panelHome, this.record.id, notice));
    this.emitHostEvent({ type: "message", message: notice });
    return true;
  }

  async cancel(): Promise<void> {
    const turn = this.activeTurn;
    const compactCapture = this.compactCapture;
    const hasCompaction = Boolean(compactCapture || this.compactInFlight);
    if (!turn && !hasCompaction && !this.pendingPermission) {
      return;
    }
    if (hasCompaction) {
      this.compactCancelRequested = true;
      this.compactEpoch += 1;
    }
    if (compactCapture) {
      compactCapture.cancelled = true;
      this.compactCapture = undefined;
    }
    if (turn) {
      turn.cancelled = true;
      const assistant = this.messages.find((entry) => entry.id === turn.assistantId);
      for (const tc of assistant?.toolCalls ?? []) {
        if (tc.status === "pending" || tc.status === "in_progress") {
          this.cancelledToolCallOwners.set(tc.toolCallId, turn.assistantId);
          while (this.cancelledToolCallOwners.size > 64) {
            const oldestKey = this.cancelledToolCallOwners.keys().next().value;
            if (oldestKey === undefined) break;
            this.cancelledToolCallOwners.delete(oldestKey);
          }
        }
      }
      this.finalizeTurnAssistant(turn);
      this.activeTurn = undefined;
    }
    this.isRunning = false;
    this.cancelPendingPermission();
    if (this.activeAcpSessionId && this.connection) {
      try {
        await this.connection.cancel(this.activeAcpSessionId);
      } catch {
        /* best effort */
      }
    }
    this.setStatus("stopped");
    if (hasCompaction) {
      this.emitLongChatSummary();
    }
  }

  async setMode(modeId: string): Promise<void> {
    if (!modeId || !this.connection || !this.activeAcpSessionId || this.isRunning) {
      return;
    }
    await this.connection.setMode(this.activeAcpSessionId, modeId);
    this.syncCurrentMode(modeId);
    await this.persistRecord({ currentModeId: modeId });
    this.emitConfig();
  }

  async setConfigOption(params: {
    configId: string;
    value: string | boolean;
    valueType?: "select" | "boolean";
    source?: "configOption" | "mode" | "model";
  }): Promise<void> {
    if (!params.configId || !this.connection || !this.activeAcpSessionId || this.isRunning) {
      return;
    }
    if (params.source === "mode") {
      await this.setMode(String(params.value));
      return;
    }
    const valueType = params.valueType === "boolean" ? "boolean" : "select";
    let updated: AcpConfigOption[] | null = null;
    if (params.source === "model") {
      try {
        updated = await this.connection.setConfigOption(
          this.activeAcpSessionId,
          params.configId,
          params.value,
          "select"
        );
      } catch (configError) {
        try {
          await this.connection.setModel(this.activeAcpSessionId, String(params.value));
        } catch {
          throw configError;
        }
      }
    } else {
      updated = await this.connection.setConfigOption(
        this.activeAcpSessionId,
        params.configId,
        params.value,
        valueType
      );
    }

    if (updated) {
      const hasMode = updated.some((opt) => opt.category === "mode" || opt.id === "mode");
      const hasModel = updated.some((opt) => opt.category === "model" || opt.id === "model");
      const preservedLegacy = this.configOptions.filter(
        (opt) => (opt.source === "mode" && !hasMode) || (opt.source === "model" && !hasModel)
      );
      this.configOptions = sortConfigOptions([...updated, ...preservedLegacy]);
    } else {
      this.configOptions = this.configOptions.map((opt) => {
        if (opt.id !== params.configId) {
          return opt;
        }
        if (opt.type === "boolean" && valueType === "boolean") {
          return { ...opt, currentValue: Boolean(params.value) };
        }
        if (opt.type === "select" && valueType === "select") {
          return { ...opt, currentValue: String(params.value) };
        }
        return opt;
      });
    }

    const modeOpt = this.configOptions.find(
      (opt): opt is Extract<AcpConfigOption, { type: "select" }> =>
        opt.type === "select" && (opt.category === "mode" || opt.id === "mode")
    );
    if (modeOpt && modeOpt.currentValue) {
      this.currentModeId = modeOpt.currentValue;
    }
    await this.persistRecord({ currentModeId: this.currentModeId });
    this.emitConfig();
  }

  private applySessionConfig(
    modes: AcpSessionModes | null | undefined,
    configOptions: AcpConfigOption[]
  ): void {
    if (modes) {
      this.availableModes = modes.availableModes ?? [];
      this.currentModeId = modes.currentModeId ?? this.availableModes[0]?.id;
    }
    this.configOptions = configOptions;
  }

  private syncCurrentMode(modeId: string): void {
    this.currentModeId = modeId;
    const hasExplicitModeOption = this.configOptions.some(
      (opt) => opt.type === "select" && (opt.category === "mode" || opt.id === "mode")
    );
    this.configOptions = this.configOptions.map((opt) => {
      if (opt.type !== "select") {
        return opt;
      }
      if (opt.category === "mode" || opt.id === "mode") {
        return { ...opt, currentValue: modeId };
      }
      if (
        !hasExplicitModeOption &&
        opt.category === "thought_level" &&
        opt.options.some((choice) => choice.value === modeId)
      ) {
        return { ...opt, currentValue: modeId };
      }
      return opt;
    });
  }

  private handleSessionUpdate(update: Record<string, unknown>): void {
    const kind = update.sessionUpdate;
    if (typeof kind !== "string") {
      return;
    }

    if (this.isReplayingLoadedHistory) {
      if (kind === "available_commands_update") {
        this.handleAvailableCommandsUpdate(update);
        return;
      }
      if (
        kind === "user_message_chunk" ||
        kind === "agent_message_chunk" ||
        kind === "agent_thought_chunk" ||
        kind === "tool_call" ||
        kind === "tool_call_update" ||
        kind === "plan" ||
        kind === "plan_update" ||
        kind === "plan_removed"
      ) {
        return;
      }
    }

    if (this.compactCapture) {
      if (kind === "agent_message_chunk") {
        const delta = extractTextFromContent(update.content);
        if (delta) {
          this.compactCapture.text += delta;
        }
        return;
      }
      if (
        kind === "agent_thought_chunk" ||
        kind === "tool_call" ||
        kind === "tool_call_update" ||
        kind === "plan" ||
        kind === "plan_update" ||
        kind === "plan_removed"
      ) {
        return;
      }
    }

    switch (kind) {
      case "agent_message_chunk":
        if (this.activeTurn && !this.activeTurn.cancelled) {
          this.setStatus("running", { phase: "replying" });
          this.handleAgentChunk(this.activeTurn, update, "text");
        }
        break;
      case "agent_thought_chunk":
        if (this.activeTurn && !this.activeTurn.cancelled) {
          this.setStatus("thinking", { phase: "thinking" });
          this.handleAgentChunk(this.activeTurn, update, "thinking");
        }
        break;
      case "tool_call": {
        if (this.activeTurn && !this.activeTurn.cancelled) {
          const info = parseToolCallFromUpdate(update, "pending");
          if (info.status === "pending" || info.status === "in_progress") {
            this.setStatus("running", { phase: "tool", detail: info.title || info.kind });
          }
          this.upsertTurnToolCall(this.activeTurn, info);
        }
        break;
      }
      case "tool_call_update": {
        const info = parseToolCallFromUpdate(update);
        const cancelledOwnerId = this.cancelledToolCallOwners.get(info.toolCallId);
        if (cancelledOwnerId) {
          this.applyTrailingCancelledToolUpdate(cancelledOwnerId, info);
          if (info.status === "completed" || info.status === "failed") {
            this.cancelledToolCallOwners.delete(info.toolCallId);
          }
        } else if (this.activeTurn && !this.activeTurn.cancelled) {
          if (info.status === "pending" || info.status === "in_progress") {
            this.setStatus("running", { phase: "tool", detail: info.title || info.kind });
          }
          this.upsertTurnToolCall(this.activeTurn, info);
        }
        break;
      }
      case "plan":
      case "plan_update":
        this.handlePlan(update);
        break;
      case "plan_removed":
        this.handlePlanRemoved(update);
        break;
      case "available_commands_update":
        this.handleAvailableCommandsUpdate(update);
        break;
      case "config_option_update":
        this.handleConfigOptionUpdate(update);
        break;
      case "current_mode_update":
        if (typeof update.currentModeId === "string") {
          this.syncCurrentMode(update.currentModeId);
          void this.persistRecord({ currentModeId: update.currentModeId });
          this.emitConfig();
        }
        break;
      case "session_info_update":
        if (typeof update.title === "string" && update.title.trim()) {
          void this.persistRecord({ explicitTitle: truncate(update.title.trim(), 72) });
        }
        break;
      case "usage_update":
        this.handleUsageUpdate(update);
        break;
    }
  }

  private handleAvailableCommandsUpdate(update: Record<string, unknown>): void {
    const raw = update.availableCommands;
    if (!Array.isArray(raw)) {
      return;
    }
    const commands: AcpAvailableCommand[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") {
        continue;
      }
      const entry = item as { name?: unknown; description?: unknown; input?: { hint?: unknown } };
      if (typeof entry.name !== "string" || !entry.name.trim()) {
        continue;
      }
      const cmd: AcpAvailableCommand = {
        name: entry.name.trim(),
        description: typeof entry.description === "string" ? entry.description : ""
      };
      if (entry.input && typeof entry.input.hint === "string" && entry.input.hint) {
        cmd.inputHint = entry.input.hint;
      }
      commands.push(cmd);
    }
    this.availableCommands = commands;
    this.emitHostEvent({ type: "commands", commands });
  }

  private handleConfigOptionUpdate(update: Record<string, unknown>): void {
    const incoming = normalizeConfigOptionsArray(update.configOptions);
    if (!incoming.length && !Array.isArray(update.configOptions)) {
      return;
    }
    const hasMode = incoming.some((opt) => opt.category === "mode" || opt.id === "mode");
    const hasModel = incoming.some((opt) => opt.category === "model" || opt.id === "model");
    const preservedLegacy = this.configOptions.filter((opt) => {
      if (opt.source === "mode") return !hasMode;
      if (opt.source === "model") return !hasModel;
      return false;
    });
    this.configOptions = sortConfigOptions([...incoming, ...preservedLegacy]);
    const modeOpt = this.configOptions.find(
      (opt): opt is Extract<AcpConfigOption, { type: "select" }> =>
        opt.type === "select" && (opt.category === "mode" || opt.id === "mode")
    );
    if (modeOpt && modeOpt.currentValue) {
      this.currentModeId = modeOpt.currentValue;
    }
    this.emitConfig();
  }

  private handleUsageUpdate(update: Record<string, unknown>): void {
    const used = typeof update.used === "number" ? update.used : undefined;
    const size = typeof update.size === "number" ? update.size : undefined;
    const cost = update.cost as { amount?: unknown; currency?: unknown } | null | undefined;
    const costAmount = typeof cost?.amount === "number" ? cost.amount : undefined;
    const costCurrency = typeof cost?.currency === "string" ? cost.currency : undefined;
    if (used === undefined && size === undefined && costAmount === undefined) {
      return;
    }
    if (used !== undefined && this.compactCapture) {
      this.compactCapture.usageUsed = used;
    } else if (used !== undefined && this.sessionUsageBaseline === undefined) {
      this.sessionUsageBaseline = used;
      if (this.isLongChat() && this.longChatMemory) {
        this.longChatMemory.sessionUsageBaseline = used;
        this.longChatMemory.updatedAt = Date.now();
        void this.persistLongChatMemory(this.longChatMemory).catch((error) => {
          this.emitHostEvent({
            type: "error",
            message: `Long Chat memory update failed: ${formatError(error)}`
          });
        });
      }
    }
    this.usage = {
      ...(used !== undefined ? { used } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(costAmount !== undefined ? { costAmount } : {}),
      ...(costCurrency ? { costCurrency } : {})
    };
    this.emitHostEvent({ type: "usage", usage: this.usage });
    this.emitLongChatSummary();
  }

  private handleAgentChunk(
    turn: ActiveTurn,
    update: Record<string, unknown>,
    channel: "text" | "thinking"
  ): void {
    const delta = extractTextFromContent(update.content);
    if (!delta) {
      return;
    }
    turn.streamingStarted = true;
    if (channel === "thinking") {
      turn.streamingThinking += delta;
    } else {
      turn.streamingText += delta;
    }
    const existing = this.messages.find((entry) => entry.id === turn.assistantId);
    this.emitHostEvent({
      type: "assistantDelta",
      id: turn.assistantId,
      text: turn.streamingText || existing?.text || "",
      thinking: turn.streamingThinking || existing?.thinking || "",
      streaming: true
    });
  }

  private upsertTurnToolCall(turn: ActiveTurn, incoming: AcpToolCallInfo): void {
    turn.streamingStarted = true;
    let idx = this.messages.findIndex((entry) => entry.id === turn.assistantId);
    if (idx < 0) {
      this.messages.push({
        id: turn.assistantId,
        role: "assistant",
        text: "",
        timestamp: Date.now(),
        toolCalls: []
      });
      idx = this.messages.length - 1;
    }
    const assistant = this.messages[idx];
    const toolCalls = [...(assistant.toolCalls ?? [])];
    const tcIdx = toolCalls.findIndex((entry) => entry.toolCallId === incoming.toolCallId);
    if (tcIdx >= 0) {
      toolCalls[tcIdx] = mergeToolCallInfo(toolCalls[tcIdx], incoming);
    } else {
      toolCalls.push(incoming);
    }
    assistant.toolCalls = toolCalls;
    if (turn.streamingText) assistant.text = turn.streamingText;
    if (turn.streamingThinking) assistant.thinking = turn.streamingThinking;
    this.messages[idx] = assistant;

    this.emitHostEvent({
      type: "assistantDelta",
      id: assistant.id,
      text: assistant.text,
      thinking: assistant.thinking ?? "",
      toolCalls: assistant.toolCalls,
      streaming: true
    });
  }

  private applyTrailingCancelledToolUpdate(assistantId: string, incoming: AcpToolCallInfo): void {
    const idx = this.messages.findIndex((entry) => entry.id === assistantId);
    if (idx < 0) {
      return;
    }
    const existing = this.messages[idx];
    const toolCalls = existing.toolCalls ? [...existing.toolCalls] : [];
    const tcIdx = toolCalls.findIndex((entry) => entry.toolCallId === incoming.toolCallId);
    if (tcIdx < 0) {
      return;
    }
    toolCalls[tcIdx] = mergeToolCallInfo(toolCalls[tcIdx], incoming);
    const updated: AcpChatMessage = { ...existing, toolCalls };
    this.messages[idx] = updated;
    void this.enqueueThreadWrite(() => appendAcpMessage(this.panelHome, this.record.id, updated));
    this.emitHostEvent({ type: "messageUpdate", message: updated });
  }

  private handlePlanRemoved(update: Record<string, unknown>): void {
    const planId =
      typeof update.planId === "string" && update.planId
        ? `plan:${update.planId}`
        : this.activeTurn?.planMessageId;
    if (!planId) {
      return;
    }
    const idx = this.messages.findIndex((entry) => entry.id === planId);
    if (idx < 0) {
      return;
    }
    this.messages.splice(idx, 1);
    this.planProgress = undefined;
    this.planProgressCounts = undefined;
    void this.enqueueThreadWrite(() => removeAcpMessage(this.panelHome, this.record.id, planId));
    this.emitHostEvent({ type: "messageRemove", id: planId });
  }

  private handlePlan(update: Record<string, unknown>): void {
    const nestedPlan =
      update.plan && typeof update.plan === "object" && !Array.isArray(update.plan)
        ? (update.plan as Record<string, unknown>)
        : undefined;
    const source = nestedPlan ?? update;
    const rawPlanId =
      typeof nestedPlan?.planId === "string" && nestedPlan.planId
        ? nestedPlan.planId
        : typeof update.planId === "string" && update.planId
          ? update.planId
          : undefined;
    if (!rawPlanId && (!this.activeTurn || this.activeTurn.cancelled)) {
      return;
    }
    const planEntries = parsePlanEntries(source);
    const text = formatPlanText(source);
    if (!planEntries.length && !text) {
      return;
    }
    if (planEntries.length > 0) {
      const completed = planEntries.filter((entry) => entry.status === "completed").length;
      this.planProgress = Math.round((completed / planEntries.length) * 100);
      this.planProgressCounts = { completed, total: planEntries.length };
      if (this.isRunning) {
        this.setStatus(this.status, { progress: this.planProgressCounts });
      }
    }
    const planId = rawPlanId
      ? `plan:${rawPlanId}`
      : (this.activeTurn ? (this.activeTurn.planMessageId ??= crypto.randomUUID()) : crypto.randomUUID());
    const existing = this.messages.find((entry) => entry.id === planId);
    const message: AcpChatMessage = {
      id: planId,
      role: "plan",
      text,
      ...(planEntries.length ? { planEntries } : {}),
      timestamp: existing?.timestamp ?? Date.now()
    };
    const index = this.messages.findIndex((entry) => entry.id === message.id);
    if (index >= 0) {
      this.messages[index] = message;
      this.emitHostEvent({ type: "messageUpdate", message });
    } else {
      this.messages.push(message);
      this.emitHostEvent({ type: "message", message });
    }
    void this.enqueueThreadWrite(() => appendAcpMessage(this.panelHome, this.record.id, message));
  }

  private finalizeTurnAssistant(turn: ActiveTurn): void {
    if (turn.finalized) {
      return;
    }
    turn.finalized = true;

    const index = this.messages.findIndex((entry) => entry.id === turn.assistantId);
    const existing = index >= 0 ? this.messages[index] : undefined;
    const text = turn.streamingText.trim() || existing?.text?.trim() || "";
    const thinking = turn.streamingThinking.trim() || existing?.thinking?.trim() || "";
    const toolCalls = existing?.toolCalls;

    if (!text && !thinking && !toolCalls?.length) {
      if (index >= 0) {
        this.messages.splice(index, 1);
      }
      return;
    }

    const assistantMessage: AcpChatMessage = {
      id: turn.assistantId,
      role: "assistant",
      text,
      ...(thinking ? { thinking } : {}),
      timestamp: existing?.timestamp ?? Date.now(),
      toolCalls: toolCalls?.length ? toolCalls : undefined,
      ...(turn.pipelineId ? { pipelineId: turn.pipelineId } : {})
    };
    this.sessionCharCount += text.length;

    if (index >= 0) {
      this.messages[index] = assistantMessage;
    } else {
      this.messages.push(assistantMessage);
    }

    void this.enqueueThreadWrite(() => appendAcpMessage(this.panelHome, this.record.id, assistantMessage));
    this.emitHostEvent({ type: "assistantDone", message: assistantMessage, streaming: false });
  }

  private enqueueThreadWrite(op: () => Promise<void>): Promise<void> {
    const next = this.threadWriteQueue.then(op, op);
    this.threadWriteQueue = next.catch(() => undefined);
    return next;
  }

  private async buildPromptBlocks(
    text: string,
    images?: AcpChatMessage["images"]
  ): Promise<AcpPromptBlock[]> {
    const blocks: AcpPromptBlock[] = [];
    if (text) {
      blocks.push({ type: "text", text });
    }
    for (const attachment of images ?? []) {
      const data = await readAcpImageBase64(this.panelHome, attachment);
      blocks.push({ type: "image", data, mimeType: attachment.mimeType });
    }
    return blocks;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.activeTurn = undefined;
    this.cancelledToolCallOwners.clear();
    this.isRunning = false;
    this.cancelPendingPermission();
    this.connection?.dispose();
    this.connection = undefined;
    this.removeAllListeners();
  }
}

function extractTextFromContent(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(extractTextFromContent).filter(Boolean).join("\n");
  if (typeof content === "object") {
    const obj = content as { text?: unknown; content?: unknown };
    if (typeof obj.text === "string") return obj.text;
    if (obj.content !== undefined) return extractTextFromContent(obj.content);
  }
  return "";
}

function normalizeToolStatus(raw: unknown, fallback: AcpToolCallStatus = "pending"): AcpToolCallStatus {
  if (raw === "pending" || raw === "in_progress" || raw === "completed" || raw === "failed") {
    return raw;
  }
  return fallback;
}

function parseLocations(raw: unknown): AcpToolCallLocation[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AcpToolCallLocation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { path?: unknown; line?: unknown };
    if (typeof rec.path !== "string" || !rec.path.trim()) continue;
    const loc: AcpToolCallLocation = { path: rec.path.trim() };
    if (typeof rec.line === "number" && Number.isFinite(rec.line) && rec.line > 0) {
      loc.line = Math.floor(rec.line);
    }
    out.push(loc);
  }
  return out.length ? out : undefined;
}

function parseToolCallFromUpdate(
  update: Record<string, unknown>,
  fallbackStatus: AcpToolCallStatus = "pending"
): AcpToolCallInfo {
  const toolCallId =
    typeof update.toolCallId === "string" && update.toolCallId
      ? update.toolCallId
      : crypto.randomUUID();
  const title = typeof update.title === "string" ? update.title : "";
  const kind = typeof update.kind === "string" ? update.kind : "";
  const status = normalizeToolStatus(update.status, fallbackStatus);
  const locations = parseLocations(update.locations);
  const content = Array.isArray(update.content) ? update.content : undefined;
  return {
    toolCallId,
    title,
    kind,
    status,
    ...(locations ? { locations } : {}),
    ...(content ? { content } : {}),
    ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : {}),
    ...(update.rawOutput !== undefined ? { rawOutput: update.rawOutput } : {})
  };
}

function mergeToolCallInfo(prev: AcpToolCallInfo, next: AcpToolCallInfo): AcpToolCallInfo {
  return {
    toolCallId: prev.toolCallId,
    title: next.title || prev.title,
    kind: next.kind || prev.kind,
    status: next.status || prev.status,
    locations: next.locations ?? prev.locations,
    content: next.content ?? prev.content,
    rawInput: next.rawInput !== undefined ? next.rawInput : prev.rawInput,
    rawOutput: next.rawOutput !== undefined ? next.rawOutput : prev.rawOutput
  };
}

function parsePlanEntries(update: Record<string, unknown>): AcpPlanEntry[] {
  const entries = update.entries;
  if (!Array.isArray(entries)) return [];
  const out: AcpPlanEntry[] = [];
  for (const item of entries) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { content?: unknown; status?: unknown; priority?: unknown };
    const content = typeof rec.content === "string" ? rec.content.trim() : "";
    if (!content) continue;
    const status: AcpPlanEntry["status"] =
      rec.status === "completed" || rec.status === "in_progress" ? rec.status : "pending";
    const priority = typeof rec.priority === "string" && rec.priority ? rec.priority : undefined;
    out.push({ content, status, ...(priority ? { priority } : {}) });
  }
  return out;
}

function formatPlanText(update: Record<string, unknown>): string {
  const entries = update.entries;
  if (Array.isArray(entries)) {
    return entries
      .map((entry) => {
        if (!entry || typeof entry !== "object") return "";
        const item = entry as { content?: unknown; status?: unknown };
        const status = typeof item.status === "string" ? `[${item.status}] ` : "";
        const content = typeof item.content === "string" ? item.content : "";
        return `${status}${content}`.trim();
      })
      .filter(Boolean)
      .join("\n");
  }
  if (typeof update.uri === "string" && update.uri.trim()) {
    return update.uri.trim();
  }
  return extractTextFromContent(update.content);
}

function truncate(text: string, maxLength: number): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return Boolean(dirPath) && fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function formatError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
