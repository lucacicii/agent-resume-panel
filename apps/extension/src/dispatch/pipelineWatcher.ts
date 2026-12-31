import * as crypto from "node:crypto";
import {
  type ChatTurnKind,
  type DispatchPendingDecision,
  type DispatchPipeline,
  type DispatchTask,
  type DispatchTaskStatus,
  type PipelineWakeupEvent
} from "@agent-resume/core/extension";
import { acpHostSocketPath, probeAcpHostSocket } from "@agent-resume/acp-host";
import { getHerdrSessionTracker } from "../terminal/herdrTerminal";
import {
  listDispatchTaskObservations,
  maybeGcDispatchBridge,
  readDispatchTask,
  type DispatchTaskObservation
} from "./dispatchBridge";
import { setPipelineMutationNotifier, withChatDispatchMutex } from "./dispatchMutex";
import {
  buildDispatchEventKey,
  isForegroundShell
} from "./dispatchTasks";
import {
  deliverPendingFollowUpLocked,
  executeStagedConflictActionLocked,
  sendPipelineTaskLocked
} from "./pipelineService";
import {
  discoverPersistedPipelineChats,
  loadPipelineStore,
  mutatePipelineStore,
  onPipelineStoreChanged
} from "./pipelineStore";
import {
  buildGitTaskDirResolver,
  checkDirWriteOccupancy,
  probeRepoForConflict
} from "./repoConflict";

const SETTLED_WAKEUP_STATUSES = new Set<DispatchTaskStatus>(["idle", "done", "blocked", "error"]);
const HEARTBEAT_FAST_MS = 3_000;
const HEARTBEAT_IDLE_TICKS = 5; // 15s when idle
const WAKEUP_RETRY_BACKOFF_MS = 5_000;
const WAKEUP_SUMMARY_MAX_CHARS = 200;

export interface PipelinePanelState {
  online: boolean;
  isRunning: boolean;
  isConnecting: boolean;
  currentTurnKind: ChatTurnKind;
  hasPendingHighPrioritySend: boolean;
}

export interface PipelineWakeupBatch {
  summaryText: string;
  eventPayload: string;
  wakeupEventIds: string[];
  events: PipelineWakeupEvent[];
  pipelineId?: string;
}

export interface PipelinePanelBinding {
  chatId: string;
  panelHome: string;
  getState: () => PipelinePanelState;
  onStateChanged: (snapshot: {
    tasks: DispatchTask[];
    pipelines: DispatchPipeline[];
    pendingDecisions: DispatchPendingDecision[];
  }) => void;
  deliverWakeupBatch: (batch: PipelineWakeupBatch) => Promise<boolean>;
  getDeliveredWakeupIds: () => ReadonlySet<string>;
}

interface PrevTaskObservation {
  status: DispatchTaskStatus;
  rawStamp?: string;
}

interface TrackedChat {
  panelHome: string;
  chatId: string;
  baselineInitialized: boolean;
  prevObsByTaskId: Map<string, PrevTaskObservation>;
  /** Task IDs absorbed silently during the first baseline pass (never emitted a wakeup). */
  baselineSwallowedTaskIds: Set<string>;
  lastTasks: DispatchTask[];
}

function computeObservationRawStamp(obs: DispatchTaskObservation): string | undefined {
  const { statusSource, terminal, task, inferredDecisionTs } = obs;
  const rawTs =
    statusSource === "exit"
      ? (terminal?.finished_ms ?? task.finishedAt)
      : statusSource === "jsonl"
        ? inferredDecisionTs
        : statusSource === "osc"
          ? terminal?.status_ms
          : undefined;
  return typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs > 0
    ? `${statusSource}:${rawTs}`
    : undefined;
}

function truncateText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) {
    return clean;
  }
  return `${clean.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function buildWakeupBatchPayload(
  events: readonly PipelineWakeupEvent[],
  pipelines: readonly DispatchPipeline[]
): PipelineWakeupBatch {
  const pipelineById = new Map(pipelines.map((p) => [p.pipelineId, p]));
  const summaryParts = events.map((ev) => ev.summaryLine);
  const summaryText = truncateText(
    summaryParts.length === 1
      ? summaryParts[0]
      : `${summaryParts.length} pipeline updates: ${summaryParts.join(" · ")}`,
    WAKEUP_SUMMARY_MAX_CHARS
  );

  const lines: string[] = [
    "[Pipeline Events Batch]",
    "Background worker status updates occurred. Advance ONLY stages pre-authorized in each pipeline's authorizedPlan; otherwise update_pipeline(status='waiting_user' or 'done') and inform the user concisely. If an eventId was already handled, ignore it."
  ];
  for (const ev of events) {
    const p = pipelineById.get(ev.pipelineId);
    lines.push(
      `\n- eventId=${ev.id} | pipelineId=${ev.pipelineId} ("${p?.title ?? ev.pipelineId}", status=${p?.status ?? "active"}) | taskId=${ev.taskId} | workerStatus=${ev.status}`
    );
    if (p?.authorizedPlan) {
      lines.push(`  authorizedPlan: ${p.authorizedPlan}`);
    }
    if (ev.detailPayload) {
      lines.push(`  detail: ${ev.detailPayload}`);
    }
  }
  const uniquePipelineIds = new Set(events.map((ev) => ev.pipelineId));
  return {
    summaryText,
    eventPayload: lines.join("\n"),
    wakeupEventIds: events.map((ev) => ev.id),
    events: [...events],
    ...(uniquePipelineIds.size === 1 ? { pipelineId: [...uniquePipelineIds][0] } : {})
  };
}

/**
 * Extension-level singleton background scheduler for Long Chat multi-pipeline execution.
 * Lives for the lifetime of `ExtensionContext`, completely decoupled from `AcpChatPanel.dispose()`.
 */
export class PipelineWatcher {
  private readonly trackedChats = new Map<string, TrackedChat>();
  private readonly panelBindings = new Map<string, PipelinePanelBinding>();
  private readonly reconcilingByChatId = new Map<string, Promise<void>>();
  private readonly reconcileAgainByChatId = new Set<string>();
  private readonly flushingByChatId = new Map<string, Promise<void>>();
  private readonly preciseTimersByChatId = new Map<string, ReturnType<typeof setTimeout>>();

  private trackerSub?: { dispose(): void };
  private storeSub?: () => void;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private idleTickCount = 0;
  private disposed = false;

  start(panelHome?: string): void {
    if (this.disposed) {
      return;
    }
    setPipelineMutationNotifier((home, chatId, reason, launchedTaskId) => {
      this.ensureTracked(home, chatId);
      if (reason === "dispatch_launched" && launchedTaskId) {
        const tracked = this.trackedChats.get(chatId);
        if (tracked) {
          // Only seed if unseen OR silently absorbed by a racing first-baseline pass;
          // never clobber an already-observed post-baseline settlement (avoids duplicate turn:seq wakeups).
          if (
            !tracked.prevObsByTaskId.has(launchedTaskId) ||
            tracked.baselineSwallowedTaskIds.delete(launchedTaskId)
          ) {
            tracked.prevObsByTaskId.set(launchedTaskId, { status: "working" });
          }
        }
      }
      this.schedulePreciseTimer(home, chatId);
      void this.reconcileChat(home, chatId);
    });
    if (!this.storeSub) {
      this.storeSub = onPipelineStoreChanged((home, chatId, store) => {
        this.pushPanelState(chatId, store.pipelines, store.pendingDecisions);
        this.schedulePreciseTimer(home, chatId);
      });
    }
    this.ensureTrackerSubscription();
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        this.onHeartbeatTick();
      }, HEARTBEAT_FAST_MS);
      this.heartbeatTimer.unref?.();
    }
    if (panelHome) {
      this.discoverPersistedChats(panelHome);
    }
  }

  /** P2-9: Discover and resume tracking persisted pipeline stores on extension startup/reload. */
  discoverPersistedChats(panelHome: string): string[] {
    if (this.disposed) {
      return [];
    }
    const discovered = discoverPersistedPipelineChats(panelHome);
    const chatIds: string[] = [];
    for (const entry of discovered) {
      chatIds.push(entry.chatId);
      this.ensureTracked(panelHome, entry.chatId);
      this.schedulePreciseTimer(panelHome, entry.chatId);
      void this.reconcileChat(panelHome, entry.chatId);
    }
    return chatIds;
  }

  dispose(): void {
    this.disposed = true;
    setPipelineMutationNotifier(undefined);
    this.trackerSub?.dispose();
    this.trackerSub = undefined;
    this.storeSub?.();
    this.storeSub = undefined;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    for (const timer of this.preciseTimersByChatId.values()) {
      clearTimeout(timer);
    }
    this.preciseTimersByChatId.clear();
    this.panelBindings.clear();
  }

  ensureTracked(panelHome: string, chatId: string): void {
    if (this.disposed) {
      return;
    }
    this.ensureTrackerSubscription();
    if (!this.trackedChats.has(chatId)) {
      this.trackedChats.set(chatId, {
        panelHome,
        chatId,
        baselineInitialized: false,
        prevObsByTaskId: new Map(),
        baselineSwallowedTaskIds: new Set(),
        lastTasks: []
      });
    }
  }

  /** P1-5: Prune any pendingWakeups already persisted in the chat thread (safe to call after async load). */
  async pruneDeliveredWakeups(
    panelHome: string,
    chatId: string,
    deliveredIds: ReadonlySet<string>
  ): Promise<number> {
    if (this.disposed || deliveredIds.size === 0) {
      return 0;
    }
    return mutatePipelineStore(panelHome, chatId, (store) => {
      const before = store.pendingWakeups.length;
      store.pendingWakeups = store.pendingWakeups.filter((ev) => !deliveredIds.has(ev.id));
      return before - store.pendingWakeups.length;
    }).catch(() => 0);
  }

  bindPanel(binding: PipelinePanelBinding): void {
    if (this.disposed) {
      return;
    }
    this.ensureTracked(binding.panelHome, binding.chatId);
    this.panelBindings.set(binding.chatId, binding);

    void (async () => {
      try {
        const deliveredIds = binding.getDeliveredWakeupIds();
        if (deliveredIds.size > 0) {
          await this.pruneDeliveredWakeups(binding.panelHome, binding.chatId, deliveredIds);
        }
        await this.reconcileChat(binding.panelHome, binding.chatId);
        await this.flushWakeups(binding.panelHome, binding.chatId);
      } catch (error) {
        console.error("[dispatch] bindPanel reconcile failed", error);
      }
    })();
  }

  unbindPanel(chatId: string): void {
    const existing = this.panelBindings.get(chatId);
    if (!existing) {
      return;
    }
    this.panelBindings.delete(chatId);
    // Watcher keeps running in the background for active/queued pipelines & pendingFollowUps.
    void this.reconcileChat(existing.panelHome, chatId);
  }

  notifyPanelIdle(chatId: string): void {
    const binding = this.panelBindings.get(chatId);
    if (!binding || this.disposed) {
      return;
    }
    void this.flushWakeups(binding.panelHome, chatId);
  }

  /**
   * Bounded retry when a `pipeline_event` turn fails or is cancelled AFTER persist+ack.
   * Retries at most once (+5s backoff with a fresh delivery ID); beyond that returns `exhausted: true`
   * so the UI displays a manual retry action instead of an infinite loop.
   */
  async handleWakeupTurnFailed(
    panelHome: string,
    chatId: string,
    events: readonly PipelineWakeupEvent[]
  ): Promise<{ requeued: number; exhausted: boolean }> {
    const retryable: PipelineWakeupEvent[] = [];
    let exhausted = false;
    const now = Date.now();
    for (const ev of events) {
      const count = ev.retryCount ?? 0;
      if (count < 1) {
        retryable.push({
          ...ev,
          id: `wk_${crypto.randomUUID().slice(0, 10)}`,
          retryCount: count + 1,
          notBeforeMs: now + WAKEUP_RETRY_BACKOFF_MS
        });
      } else {
        exhausted = true;
      }
    }
    if (retryable.length > 0) {
      await mutatePipelineStore(panelHome, chatId, (store) => {
        store.pendingWakeups.push(...retryable);
      });
      this.schedulePreciseTimer(panelHome, chatId);
    }
    return { requeued: retryable.length, exhausted };
  }

  /** Manually re-enqueue a failed wakeup batch (triggered by user clicking Retry in UI). */
  async retryWakeupsManually(
    panelHome: string,
    chatId: string,
    events: readonly PipelineWakeupEvent[]
  ): Promise<void> {
    if (!events.length) {
      return;
    }
    await mutatePipelineStore(panelHome, chatId, (store) => {
      for (const ev of events) {
        store.pendingWakeups.push({
          ...ev,
          id: `wk_${crypto.randomUUID().slice(0, 10)}`,
          retryCount: 1,
          notBeforeMs: undefined
        });
      }
    });
    await this.flushWakeups(panelHome, chatId);
  }

  /** Single-flight per-chat reconciliation pass (coalesces overlapping tracker/timer ticks). */
  reconcileChat(panelHome: string, chatId: string): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    this.ensureTracked(panelHome, chatId);
    const inflight = this.reconcilingByChatId.get(chatId);
    if (inflight) {
      this.reconcileAgainByChatId.add(chatId);
      return inflight;
    }
    let finished = false;
    const run = (async () => {
      try {
        await this.runReconcilePass(panelHome, chatId);
      } catch (error) {
        console.error("[dispatch] reconcileChat failed", error);
      } finally {
        finished = true;
        this.reconcilingByChatId.delete(chatId);
        if (this.reconcileAgainByChatId.delete(chatId) && !this.disposed) {
          void this.reconcileChat(panelHome, chatId);
        }
      }
    })();
    if (!finished) {
      this.reconcilingByChatId.set(chatId, run);
    }
    return run;
  }

  /** Single-flight wakeup flush removing ONLY the exact `sentIds` delivered in this batch. */
  flushWakeups(panelHome: string, chatId: string): Promise<void> {
    if (this.disposed) {
      return Promise.resolve();
    }
    const inflight = this.flushingByChatId.get(chatId);
    if (inflight) {
      return inflight;
    }
    let finished = false;
    const run = (async () => {
      try {
        const binding = this.panelBindings.get(chatId);
        if (!binding) {
          return;
        }
        const state = binding.getState();
        if (!state.online || state.isRunning || state.isConnecting || state.hasPendingHighPrioritySend) {
          return;
        }

        // P1-5: Always re-check currently loaded thread wakeupEventIds immediately before flushing
        // so crash-recovery pruning works even when thread messages loaded after bindPanel().
        const deliveredIds = binding.getDeliveredWakeupIds();
        if (deliveredIds.size > 0) {
          await this.pruneDeliveredWakeups(panelHome, chatId, deliveredIds);
        }

        const store = loadPipelineStore(panelHome, chatId);
        const now = Date.now();
        const ready = store.pendingWakeups.filter(
          (ev) => (!ev.notBeforeMs || ev.notBeforeMs <= now) && !deliveredIds.has(ev.id)
        );
        if (ready.length === 0) {
          this.schedulePreciseTimer(panelHome, chatId);
          return;
        }

        const batch = buildWakeupBatchPayload(ready, store.pipelines);
        const sentIds = new Set(batch.wakeupEventIds);
        const accepted = await binding.deliverWakeupBatch(batch);
        if (accepted) {
          await mutatePipelineStore(panelHome, chatId, (draft) => {
            draft.pendingWakeups = draft.pendingWakeups.filter((ev) => !sentIds.has(ev.id));
          });
        }
      } catch (error) {
        console.error("[dispatch] flushWakeups failed", error);
      } finally {
        finished = true;
        this.flushingByChatId.delete(chatId);
      }
    })();
    if (!finished) {
      this.flushingByChatId.set(chatId, run);
    }
    return run;
  }

  private ensureTrackerSubscription(): void {
    if (this.trackerSub || this.disposed) {
      return;
    }
    const tracker = getHerdrSessionTracker();
    if (!tracker) {
      return;
    }
    this.trackerSub = tracker.onDidChange(() => {
      for (const tracked of this.trackedChats.values()) {
        void this.reconcileChat(tracked.panelHome, tracked.chatId);
      }
    });
  }

  private onHeartbeatTick(): void {
    if (this.disposed || this.trackedChats.size === 0) {
      return;
    }
    this.ensureTrackerSubscription();
    let anyBusy = false;
    for (const tracked of this.trackedChats.values()) {
      const store = loadPipelineStore(tracked.panelHome, tracked.chatId);
      const hasFollowUps = Object.values(store.pendingFollowUpsByTaskId).some((list) => list.length > 0);
      const hasQueued = store.pipelines.some((p) => p.status === "queued");
      const hasWorking = tracked.lastTasks.some((t) => t.status === "working" || t.status === "blocked");
      if (hasFollowUps || hasQueued || hasWorking) {
        anyBusy = true;
        break;
      }
    }
    if (anyBusy) {
      this.idleTickCount = 0;
      for (const tracked of this.trackedChats.values()) {
        void this.reconcileChat(tracked.panelHome, tracked.chatId);
      }
      return;
    }
    this.idleTickCount += 1;
    if (this.idleTickCount >= HEARTBEAT_IDLE_TICKS) {
      this.idleTickCount = 0;
      for (const tracked of this.trackedChats.values()) {
        void this.reconcileChat(tracked.panelHome, tracked.chatId);
      }
    }
  }

  private schedulePreciseTimer(panelHome: string, chatId: string): void {
    const existing = this.preciseTimersByChatId.get(chatId);
    if (existing) {
      clearTimeout(existing);
      this.preciseTimersByChatId.delete(chatId);
    }
    if (this.disposed) {
      return;
    }
    const store = loadPipelineStore(panelHome, chatId);
    const now = Date.now();
    let earliestMs: number | undefined;
    const consider = (ts?: number) => {
      if (typeof ts !== "number" || !Number.isFinite(ts)) {
        return;
      }
      if (earliestMs === undefined || ts < earliestMs) {
        earliestMs = ts;
      }
    };
    for (const list of Object.values(store.pendingFollowUpsByTaskId)) {
      const head = list[0];
      if (!head) {
        continue;
      }
      if (head.notBeforeMs && head.notBeforeMs > now) {
        consider(head.notBeforeMs);
      } else if (head.fallbackSendAtMs && head.fallbackSendAtMs > now) {
        consider(head.fallbackSendAtMs);
      } else if (head.maxWaitAtMs && head.maxWaitAtMs > now) {
        consider(Math.min(now + 1_000, head.maxWaitAtMs));
      }
    }
    for (const ev of store.pendingWakeups) {
      if (ev.notBeforeMs && ev.notBeforeMs > now) {
        consider(ev.notBeforeMs);
      }
    }
    if (earliestMs === undefined) {
      return;
    }
    const delayMs = Math.max(50, Math.min(earliestMs - now + 20, 60_000));
    const timer = setTimeout(() => {
      this.preciseTimersByChatId.delete(chatId);
      void this.reconcileChat(panelHome, chatId).then(() => this.flushWakeups(panelHome, chatId));
    }, delayMs);
    timer.unref?.();
    this.preciseTimersByChatId.set(chatId, timer);
  }

  private pushPanelState(
    chatId: string,
    pipelines: DispatchPipeline[],
    pendingDecisions: DispatchPendingDecision[]
  ): void {
    const binding = this.panelBindings.get(chatId);
    const tracked = this.trackedChats.get(chatId);
    if (!binding || !tracked) {
      return;
    }
    try {
      binding.onStateChanged({
        tasks: tracked.lastTasks,
        pipelines,
        pendingDecisions
      });
    } catch {
      /* isolate UI push failures */
    }
  }

  private async runReconcilePass(panelHome: string, chatId: string): Promise<void> {
    const tracked = this.trackedChats.get(chatId);
    if (!tracked) {
      return;
    }

    // 1. Refresh authoritative task observations.
    const observations = await listDispatchTaskObservations(chatId, panelHome, { refresh: true });
    const tracker = getHerdrSessionTracker();
    const daemonAvailable = Boolean(tracker && tracker.isDaemonAvailable());
    const tasks = observations.map((o) => o.task);
    tracked.lastTasks = tasks;
    const obsByTaskId = new Map(observations.map((o) => [o.task.taskId, o]));

    const isFirstBaseline = !tracked.baselineInitialized;
    const preBaselineSeededIds = isFirstBaseline
      ? new Set(tracked.prevObsByTaskId.keys())
      : undefined;
    if (isFirstBaseline) {
      for (const obs of observations) {
        if (!tracked.prevObsByTaskId.has(obs.task.taskId)) {
          tracked.prevObsByTaskId.set(obs.task.taskId, {
            status: obs.task.status,
            rawStamp: computeObservationRawStamp(obs)
          });
          tracked.baselineSwallowedTaskIds.add(obs.task.taskId);
        }
      }
      tracked.baselineInitialized = true;
    }

    // 2. Drain per-worker pendingFollowUps inside `withChatDispatchMutex(chatId)`.
    // P1-1: Never treat missing terminals as dead while Herdr daemon is temporarily unavailable!
    const deliveredFollowUpTaskIds = new Set<string>();
    const storeBeforeDrain = loadPipelineStore(panelHome, chatId);
    const followUpTaskIds = Object.keys(storeBeforeDrain.pendingFollowUpsByTaskId).filter(
      (id) => (storeBeforeDrain.pendingFollowUpsByTaskId[id]?.length ?? 0) > 0
    );

    if (daemonAvailable && followUpTaskIds.length > 0) {
      try {
        const taskDirResolver = await buildGitTaskDirResolver(tasks);
        await withChatDispatchMutex(chatId, async () => {
          for (const taskId of followUpTaskIds) {
            try {
              const store = loadPipelineStore(panelHome, chatId);
              const queue = store.pendingFollowUpsByTaskId[taskId];
              const head = queue?.[0];
              if (!head) {
                continue;
              }
              const obs = obsByTaskId.get(taskId);
              const task = obs?.task;
              const terminal = obs?.terminal;
              const now = Date.now();

              // Authoritative daemon confirms terminal is no longer live.
              if (!task || !terminal || terminal.state !== "live") {
                // If worker exited while a non-resume follow-up was queued and has a sessionRef, try auto-resume first!
                if (task && task.sessionRef && typeof head.notBeforeMs !== "number") {
                  try {
                    const resumed = await sendPipelineTaskLocked({
                      chatId,
                      panelHome,
                      taskId,
                      text: head.text,
                      filePath: head.filePath,
                      delivery: "auto"
                    });
                    if (resumed.ok === true || resumed.status === "conflict_pending") {
                      deliveredFollowUpTaskIds.add(taskId);
                      await mutatePipelineStore(panelHome, chatId, (draft) => {
                        const list = draft.pendingFollowUpsByTaskId[taskId];
                        if (list?.[0]?.id === head.id) {
                          list.shift();
                          if (list.length === 0) {
                            delete draft.pendingFollowUpsByTaskId[taskId];
                          }
                        }
                      });
                      continue;
                    }
                  } catch {
                    // Fall through to dead-letter error wakeup below.
                  }
                }
                await mutatePipelineStore(panelHome, chatId, (draft) => {
                  const list = draft.pendingFollowUpsByTaskId[taskId];
                  if (list?.[0]?.id === head.id) {
                    list.shift();
                    if (list.length === 0) {
                      delete draft.pendingFollowUpsByTaskId[taskId];
                    }
                  }
                  if (task?.pipelineId) {
                    const errKey = `${taskId}:followup_dead:${head.id}`;
                    if (!draft.handledEventKeys.includes(errKey)) {
                      draft.handledEventKeys.push(errKey);
                      draft.pendingWakeups.push({
                        id: `wk_${crypto.randomUUID().slice(0, 10)}`,
                        pipelineId: task.pipelineId,
                        taskId,
                        status: "error",
                        eventKey: errKey,
                        summaryLine: `Worker ${taskId} exited before queued follow-up could be delivered.`,
                        detailPayload: `Queued follow-up failed because worker terminal exited. Text: ${truncateText(head.text, 200)}`,
                        createdAt: now
                      });
                    }
                  }
                });
                continue;
              }

              // Never auto-deliver into a blocked terminal.
              if (task.status === "blocked") {
                continue;
              }

              // Interactive resume readiness + foreground shell guard.
              const isResumeFollowUp = typeof head.notBeforeMs === "number";
              if (isResumeFollowUp) {
                if (now < head.notBeforeMs!) {
                  continue;
                }
                if (isForegroundShell(terminal)) {
                  if (typeof head.maxWaitAtMs === "number" && now >= head.maxWaitAtMs) {
                    await mutatePipelineStore(panelHome, chatId, (draft) => {
                      const list = draft.pendingFollowUpsByTaskId[taskId];
                      if (list?.[0]?.id === head.id) {
                        list.shift();
                        if (list.length === 0) {
                          delete draft.pendingFollowUpsByTaskId[taskId];
                        }
                      }
                      if (task.pipelineId) {
                        const errKey = `${taskId}:resume_shell_timeout:${head.id}`;
                        if (!draft.handledEventKeys.includes(errKey)) {
                          draft.handledEventKeys.push(errKey);
                          draft.pendingWakeups.push({
                            id: `wk_${crypto.randomUUID().slice(0, 10)}`,
                            pipelineId: task.pipelineId,
                            taskId,
                            status: "error",
                            eventKey: errKey,
                            summaryLine: `Resumed worker ${taskId} stayed in shell past timeout; follow-up aborted.`,
                            detailPayload: `Refused to type follow-up into plain shell (${terminal.foreground?.name ?? "shell"}).`,
                            createdAt: now
                          });
                        }
                      }
                    });
                  }
                  continue;
                }
                const oscIdle = task.status === "idle" || task.status === "done";
                const fallbackReady =
                  typeof head.fallbackSendAtMs === "number" && now >= head.fallbackSendAtMs;
                if (!oscIdle && !fallbackReady) {
                  continue;
                }
              } else {
                if (task.status !== "idle" && task.status !== "done") {
                  continue;
                }
              }

              // Re-check write occupancy on the worker's ACTUAL projectPath directory before delivering.
              if (task.mode !== "readonly") {
                const probe = await probeRepoForConflict(task.projectPath);
                const occupancy = checkDirWriteOccupancy(
                  probe.effectiveDir,
                  store.pipelines,
                  tasks,
                  store.retiredTasksById,
                  task.pipelineId,
                  taskDirResolver
                );
                if (occupancy.occupied) {
                  const targetPipelineId = task.pipelineId ?? `p_${taskId}`;
                  const hasExistingConflict = store.pendingDecisions.some(
                    (dec) => dec.kind === "repo_conflict" && dec.pipelineId === targetPipelineId
                  );
                  if (!hasExistingConflict) {
                    const owner = store.pipelines.find((p) => p.pipelineId === task.pipelineId);
                    await mutatePipelineStore(panelHome, chatId, (draft) => {
                      const stillHasConflict = draft.pendingDecisions.some(
                        (dec) => dec.kind === "repo_conflict" && dec.pipelineId === targetPipelineId
                      );
                      if (stillHasConflict) {
                        return;
                      }
                      const list = draft.pendingFollowUpsByTaskId[taskId];
                      if (list?.[0]?.id !== head.id) {
                        return;
                      }
                      list.shift();
                      if (list.length === 0) {
                        delete draft.pendingFollowUpsByTaskId[taskId];
                      }
                      draft.pendingDecisions.push({
                        decisionId: `dec_${crypto.randomUUID().slice(0, 8)}`,
                        kind: "repo_conflict",
                        chatId,
                        pipelineId: targetPipelineId,
                        pipelineTitle: owner?.title ?? task.name ?? taskId,
                        effectiveDir: probe.effectiveDir,
                        repoRoot: probe.repoRoot,
                        isGitRepo: probe.isGitRepo,
                        hasUnbornHead: probe.hasUnbornHead,
                        hasDirtyWorkingTree: probe.hasDirtyWorkingTree,
                        conflictingPipelines: occupancy.conflictingPipelines.map((p) => ({
                          pipelineId: p.pipelineId,
                          title: p.title,
                          status: p.status
                        })),
                        conflictingOrphanTaskIds: occupancy.conflictingOrphanTasks.map((t) => t.taskId),
                        stagedAction: {
                          kind: "send_task",
                          taskId,
                          text: head.text,
                          effectiveDir: probe.effectiveDir,
                          repoRoot: probe.repoRoot
                        },
                        ...(owner ? { previousPipelineStatus: owner.status } : {}),
                        createdAt: now
                      });
                    });
                  }
                  continue;
                }
              }

              // Deliver first, pop ONLY on confirmed send (prevents losing head on transient I/O errors).
              try {
                await deliverPendingFollowUpLocked({ panelHome, chatId, taskId, item: head });
                deliveredFollowUpTaskIds.add(taskId);
                await mutatePipelineStore(panelHome, chatId, (draft) => {
                  const list = draft.pendingFollowUpsByTaskId[taskId];
                  if (list?.[0]?.id === head.id) {
                    list.shift();
                    if (list.length === 0) {
                      delete draft.pendingFollowUpsByTaskId[taskId];
                    }
                  }
                });
              } catch {
                // Keep head in queue for retry on next tick.
              }
            } catch (taskErr) {
              console.error(`[dispatch] follow-up drain failed for task ${taskId}`, taskErr);
            }
          }
        });
      } catch (drainErr) {
        console.error("[dispatch] follow-up drain pass failed", drainErr);
      }
    }

    // 3. Detect status transitions AND same-status newer-timestamp completions (P1-2),
    // atomically persisting handledEventKeys + transitionSeq + pendingWakeups.
    if (!isFirstBaseline || (preBaselineSeededIds && preBaselineSeededIds.size > 0)) {
      try {
        const storeAfterDrain = loadPipelineStore(panelHome, chatId);
        const pendingTransitions: Array<{
          obs: DispatchTaskObservation;
          summaryLine: string;
          detailPayload: string;
        }> = [];

        for (const obs of observations) {
          const { task } = obs;
          if (isFirstBaseline && !preBaselineSeededIds?.has(task.taskId)) {
            continue;
          }
          const prev = tracked.prevObsByTaskId.get(task.taskId);
          const rawStamp = computeObservationRawStamp(obs);

          // If we just delivered a queued follow-up on this tick, mark prev as "working" so the
          // NEXT settled observation (even with same status idle/done + newer timestamp) wakes up!
          if (deliveredFollowUpTaskIds.has(task.taskId)) {
            tracked.prevObsByTaskId.set(task.taskId, { status: "working", rawStamp });
            continue;
          }

          tracked.prevObsByTaskId.set(task.taskId, { status: task.status, rawStamp });

          if (!task.pipelineId) {
            continue;
          }
          if (task.stopReason === "user") {
            continue;
          }
          if ((storeAfterDrain.pendingFollowUpsByTaskId[task.taskId]?.length ?? 0) > 0) {
            continue;
          }
          if (!SETTLED_WAKEUP_STATUSES.has(task.status)) {
            continue;
          }

          const statusChanged = prev?.status !== task.status;
          const timestampAdvanced = rawStamp !== undefined && rawStamp !== prev?.rawStamp;
          if (!statusChanged && !timestampAdvanced) {
            continue;
          }

          const pipeline = storeAfterDrain.pipelines.find((p) => p.pipelineId === task.pipelineId);
          let detailSnippet = "";
          try {
            const read = await readDispatchTask(chatId, task.taskId, 20, panelHome, 600);
            if (read.result?.text) {
              detailSnippet = truncateText(read.result.text, 500);
              if (read.result.outputFile) {
                detailSnippet = `${detailSnippet} (outputFile=${read.result.outputFile})`;
              }
            } else if (read.screenTail) {
              detailSnippet = truncateText(read.screenTail, 400);
            }
          } catch {
            detailSnippet = task.message ?? "";
          }
          const label = pipeline?.title ?? task.name ?? task.taskId;
          const summaryLine = `${label} (${task.provider || "worker"} ${task.taskId}): ${task.status}`;
          pendingTransitions.push({ obs, summaryLine, detailPayload: detailSnippet });
        }

        if (pendingTransitions.length > 0) {
          const now = Date.now();
          await mutatePipelineStore(panelHome, chatId, (draft) => {
            for (const item of pendingTransitions) {
              const { task, terminal, statusSource, inferredDecisionTs } = item.obs;
              if (!task.pipelineId) {
                continue;
              }
              const nextSeq = (draft.transitionSeqByTaskId[task.taskId] ?? 0) + 1;
              const eventKey = buildDispatchEventKey({
                taskId: task.taskId,
                address: task.address,
                nextStatus: task.status,
                statusSource,
                terminal,
                finishedAt: task.finishedAt,
                inferredDecisionTs,
                transitionSeq: nextSeq
              });
              if (draft.handledEventKeys.includes(eventKey)) {
                continue;
              }
              draft.transitionSeqByTaskId[task.taskId] = nextSeq;
              draft.handledEventKeys.push(eventKey);
              draft.pendingWakeups.push({
                id: `wk_${crypto.randomUUID().slice(0, 10)}`,
                pipelineId: task.pipelineId,
                taskId: task.taskId,
                status: task.status,
                eventKey,
                summaryLine: item.summaryLine,
                detailPayload: item.detailPayload,
                createdAt: now
              });
              const pipeline = draft.pipelines.find((p) => p.pipelineId === task.pipelineId);
              if (pipeline) {
                pipeline.lastActivityAt = now;
                pipeline.updatedAt = now;
              }
            }
          });
        }
      } catch (transitionErr) {
        console.error("[dispatch] transition detection failed", transitionErr);
      }
    }

    // 4. Release `queued` pipelines using unified `queuedAction` inside `withChatDispatchMutex(chatId)`.
    // P1-1: Only release queued pipelines when Herdr daemon snapshot is authoritative.
    const storeBeforeQueue = loadPipelineStore(panelHome, chatId);
    const queuedPipelines = storeBeforeQueue.pipelines
      .filter((p) => p.status === "queued" && Boolean(p.queuedAction))
      .sort((a, b) => (a.queuedAction?.enqueuedAt ?? 0) - (b.queuedAction?.enqueuedAt ?? 0));

    if (daemonAvailable && queuedPipelines.length > 0) {
      try {
        const taskDirResolver = await buildGitTaskDirResolver(tasks);
        await withChatDispatchMutex(chatId, async () => {
          for (const candidate of queuedPipelines) {
            try {
              const freshStore = loadPipelineStore(panelHome, chatId);
              const pipeline = freshStore.pipelines.find((p) => p.pipelineId === candidate.pipelineId);
              if (!pipeline || pipeline.status !== "queued" || !pipeline.queuedAction) {
                continue;
              }
              const occupancy = checkDirWriteOccupancy(
                pipeline.queuedAction.effectiveDir,
                freshStore.pipelines,
                tasks,
                freshStore.retiredTasksById,
                pipeline.pipelineId,
                taskDirResolver
              );
              if (occupancy.occupied) {
                continue;
              }
              const staged = pipeline.queuedAction.action;
              const result = await executeStagedConflictActionLocked(
                panelHome,
                chatId,
                pipeline.pipelineId,
                staged,
                false,
                { fromQueuedRelease: true }
              );
              if (result && result.status === "conflict_pending") {
                continue;
              }
              // P1-4b: Do NOT silently discard queuedAction when execution fails (e.g. worker_retired / worker_not_resumable).
              if (result && result.ok === false) {
                const errText = String(result.message ?? result.error ?? "Queued action failed to execute.");
                const now = Date.now();
                await mutatePipelineStore(panelHome, chatId, (draft) => {
                  const target = draft.pipelines.find((p) => p.pipelineId === pipeline.pipelineId);
                  if (target) {
                    target.status = "blocked";
                    target.summary = truncateText(errText, 120);
                    target.queuedAction = undefined;
                    target.updatedAt = now;
                    target.lastActivityAt = now;
                  }
                  const errKey = `${pipeline.pipelineId}:queued_failed:${pipeline.queuedAction?.enqueuedAt ?? now}`;
                  if (!draft.handledEventKeys.includes(errKey)) {
                    draft.handledEventKeys.push(errKey);
                    draft.pendingWakeups.push({
                      id: `wk_${crypto.randomUUID().slice(0, 10)}`,
                      pipelineId: pipeline.pipelineId,
                      taskId: staged.kind === "send_task" ? staged.taskId : "",
                      status: "error",
                      eventKey: errKey,
                      summaryLine: `${pipeline.title}: queued action failed (${String(result.error ?? "error")})`,
                      detailPayload: `${errText}${result.outputFile ? ` (outputFile=${String(result.outputFile)})` : ""}`,
                      createdAt: now
                    });
                  }
                });
                continue;
              }
              await mutatePipelineStore(panelHome, chatId, (draft) => {
                const target = draft.pipelines.find((p) => p.pipelineId === pipeline.pipelineId);
                if (target) {
                  target.status = "active";
                  target.queuedAction = undefined;
                  target.updatedAt = Date.now();
                  target.lastActivityAt = Date.now();
                }
              });
            } catch (releaseErr) {
              console.error(`[dispatch] queued release failed for pipeline ${candidate.pipelineId}`, releaseErr);
            }
          }
        });
      } catch (queueErr) {
        console.error("[dispatch] queued release pass failed", queueErr);
      }
    }

    // 5. Push updated snapshot to bound panel, schedule precise timers, and flush wakeups.
    const latestStore = loadPipelineStore(panelHome, chatId);
    this.pushPanelState(chatId, latestStore.pipelines, latestStore.pendingDecisions);
    this.schedulePreciseTimer(panelHome, chatId);
    await this.flushWakeups(panelHome, chatId);

    // 6. GC idle UDS bridges when panel is unbound and no active resources remain.
    if (!this.panelBindings.has(chatId)) {
      const hasActivePipeline = latestStore.pipelines.some(
        (p) =>
          p.status === "active" ||
          p.status === "queued" ||
          p.status === "waiting_user" ||
          p.status === "blocked"
      );
      const hasLiveWorker = tasks.some((t) => t.terminalState === "live");
      const hasPendingFollowUps = Object.values(latestStore.pendingFollowUpsByTaskId).some(
        (list) => list.length > 0
      );
      const canGc = !hasActivePipeline && !hasLiveWorker && !hasPendingFollowUps;
      let hostOffline = false;
      if (canGc) {
        hostOffline = !(await probeAcpHostSocket(acpHostSocketPath(panelHome, chatId), 250).catch(
          () => false
        ));
      }
      const gced = await maybeGcDispatchBridge(panelHome, chatId, { canGc, hostOffline });
      if (gced && latestStore.pendingWakeups.length === 0) {
        this.trackedChats.delete(chatId);
      }
    }
  }
}

let sharedPipelineWatcher: PipelineWatcher | undefined;

export function getSharedPipelineWatcher(): PipelineWatcher {
  if (!sharedPipelineWatcher) {
    sharedPipelineWatcher = new PipelineWatcher();
  }
  return sharedPipelineWatcher;
}

export function disposeSharedPipelineWatcher(): void {
  sharedPipelineWatcher?.dispose();
  sharedPipelineWatcher = undefined;
}
