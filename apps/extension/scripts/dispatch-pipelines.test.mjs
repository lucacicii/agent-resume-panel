#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import Module, { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

let activeTracker;
let launchCommandOverride;
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") {
    return {
      env: { language: "en" },
      workspace: {
        workspaceFolders: [],
        getConfiguration: () => ({ get: (_k, d) => d })
      }
    };
  }
  if (
    request === "../terminal/herdrTerminal" &&
    parent?.filename?.includes(path.join("out", "dispatch") + path.sep)
  ) {
    return {
      getHerdrSessionTracker: () => activeTracker,
      launchCommandInHerdr: async (opts) => {
        if (launchCommandOverride) {
          return launchCommandOverride(opts);
        }
        return { launched: true, prefillAddress: "term-resumed" };
      }
    };
  }
  if (
    request === "../catalog" &&
    parent?.filename?.includes(path.join("out", "dispatch") + path.sep)
  ) {
    return {
      loadCatalogSettings: () => ({ dbPath: "" }),
      querySessionsByExactTitle: async () => [],
      querySessionTranscriptRefs: async () => undefined
    };
  }
  return origLoad.call(this, request, parent, isMain);
};

const require = createRequire(import.meta.url);
const {
  DISPATCH_LABEL_CHAT,
  DISPATCH_LABEL_MODE,
  DISPATCH_LABEL_OUTPUT,
  DISPATCH_LABEL_PIPELINE,
  DISPATCH_LABEL_PROJECT,
  DISPATCH_LABEL_PROVIDER,
  DISPATCH_LABEL_STAGE,
  DISPATCH_LABEL_TASK
} = require("@agent-resume/core/extension");
const {
  buildDispatchEventKey,
  collectDispatchTasks,
  inferDispatchStatusDetailFromJsonlTail,
  isForegroundShell,
  pickCanonicalTerminal
} = require("../out/dispatch/dispatchTasks.js");
const { mergeLatestPersistedIntoList } = require("../out/dispatch/dispatchBridge.js");
const {
  clearChatTurnContext,
  setChatTurnContext,
  withChatDispatchMutex
} = require("../out/dispatch/dispatchMutex.js");
const {
  loadPipelineStore,
  mutatePipelineStore
} = require("../out/dispatch/pipelineStore.js");
const {
  checkDirWriteOccupancy,
  createPipelineWorktree,
  findEvictableIdleWriteWorkers,
  probeRepoForConflict,
  removePipelineWorktree
} = require("../out/dispatch/repoConflict.js");
const {
  buildPipelineContextPrefix,
  buildRouteDecisionReplayPrefix,
  findLatestRealUserMessage
} = require("../out/dispatch/pipelineContext.js");
const {
  createPipeline,
  dispatchPipelineTask,
  requestPipelineRoute,
  resolveDecision,
  sendPipelineTask,
  stopPipeline,
  updatePipeline
} = require("../out/dispatch/pipelineService.js");
const { PipelineWatcher } = require("../out/dispatch/pipelineWatcher.js");
const { discoverPersistedPipelineChats } = require("../out/dispatch/pipelineStore.js");

function makeTerm(chatId, taskId, overrides = {}) {
  return {
    address: `term-${taskId}`,
    name: `worker-${taskId}`,
    cwd: "/repo",
    state: "live",
    created_ms: 1000,
    turn: 1,
    foreground: null,
    status: null,
    ...overrides,
    labels: {
      [DISPATCH_LABEL_CHAT]: chatId,
      [DISPATCH_LABEL_TASK]: taskId,
      [DISPATCH_LABEL_PROVIDER]: "omp",
      [DISPATCH_LABEL_PROJECT]: "/repo",
      [DISPATCH_LABEL_PIPELINE]: "p_1",
      [DISPATCH_LABEL_STAGE]: "impl",
      [DISPATCH_LABEL_MODE]: "write",
      [DISPATCH_LABEL_OUTPUT]: "/tmp/out.md",
      ...(overrides.labels ?? {})
    }
  };
}

test("pickCanonicalTerminal & collectDispatchTasks prefer live/newest and dedup same taskId", () => {
  const oldFinished = makeTerm("c1", "t1", {
    address: "term-old",
    state: "finished",
    created_ms: 1000
  });
  const newLive = makeTerm("c1", "t1", {
    address: "term-new",
    state: "live",
    created_ms: 2000
  });
  const picked = pickCanonicalTerminal([oldFinished, newLive], "c1", "t1");
  assert.equal(picked?.address, "term-new");

  const list = collectDispatchTasks([oldFinished, newLive], "c1");
  assert.equal(list.length, 1);
  assert.equal(list[0].address, "term-new");
  assert.equal(list[0].pipelineId, "p_1");
  assert.equal(list[0].stage, "impl");
  assert.equal(list[0].mode, "write");

  // mergeLatestPersistedIntoList preserves pipelineId/stage/mode across stale computed snapshots.
  const merged = mergeLatestPersistedIntoList(
    [{ ...list[0], pipelineId: undefined, stage: undefined, mode: undefined }],
    [list[0]],
    [oldFinished, newLive],
    "c1"
  );
  assert.equal(merged[0].pipelineId, "p_1");
  assert.equal(merged[0].stage, "impl");
  assert.equal(merged[0].mode, "write");
});

test("buildDispatchEventKey uses authoritative source timestamp and turn:seq fallback without max:", () => {
  const tail = JSON.stringify({
    type: "message",
    timestamp: "2026-12-31T10:00:05.000Z",
    message: { role: "assistant", stopReason: "stop" }
  });
  const detail = inferDispatchStatusDetailFromJsonlTail(tail);
  assert.equal(detail?.status, "done");
  assert.equal(detail?.lastDecisionTs, Date.parse("2026-12-31T10:00:05.000Z"));

  // Stale terminal.status_ms must NOT shadow JSONL inferredDecisionTs.
  const keyJsonl = buildDispatchEventKey({
    taskId: "t1",
    address: "addr1",
    nextStatus: "done",
    statusSource: "jsonl",
    terminal: { status_ms: 1111, turn: 2 },
    inferredDecisionTs: detail.lastDecisionTs,
    transitionSeq: 1
  });
  assert.equal(keyJsonl, `t1:addr1:done:jsonl:${detail.lastDecisionTs}`);

  // When rawTs is missing, goes straight to turn:seq (never falls back to stale status_ms).
  const keyFallback1 = buildDispatchEventKey({
    taskId: "t1",
    address: "addr1",
    nextStatus: "idle",
    statusSource: "jsonl",
    terminal: { status_ms: 1111, turn: 3 },
    inferredDecisionTs: undefined,
    transitionSeq: 4
  });
  const keyFallback2 = buildDispatchEventKey({
    taskId: "t1",
    address: "addr1",
    nextStatus: "idle",
    statusSource: "jsonl",
    terminal: { status_ms: 1111, turn: 3 },
    inferredDecisionTs: undefined,
    transitionSeq: 5
  });
  assert.equal(keyFallback1, "t1:addr1:idle:turn:3:seq:4");
  assert.notEqual(keyFallback1, keyFallback2);

  assert.equal(isForegroundShell({ foreground: { name: "-zsh", pid: 1, argv: [], cwd: "/" } }), true);
  assert.equal(isForegroundShell({ foreground: { name: "pwsh.exe", pid: 1, argv: [], cwd: "/" } }), true);
  assert.equal(isForegroundShell({ foreground: { name: "claude", pid: 1, argv: [], cwd: "/" } }), false);
});

test("pipelineStore serializes concurrent mutations with zero lost updates", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arp-pstore-"));
  try {
    await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        mutatePipelineStore(tmp, "chat-conc", (store) => {
          const list = store.pendingFollowUpsByTaskId["t1"] ?? [];
          list.push({ id: `f_${i}`, text: `msg ${i}`, createdAt: i });
          store.pendingFollowUpsByTaskId["t1"] = list;
        })
      )
    );
    const loaded = loadPipelineStore(tmp, "chat-conc");
    assert.equal(loaded.pendingFollowUpsByTaskId["t1"].length, 15);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("checkDirWriteOccupancy & findEvictableIdleWriteWorkers enforce all 3 rules and retired exclusion", () => {
  const repoA = "/tmp/repo-a";
  const wtA = "/tmp/worktrees/repo-a-p2";

  const pDoneWorking = {
    pipelineId: "p_done_working",
    chatId: "c",
    title: "Done but still working",
    summary: "",
    status: "done",
    projectPath: repoA,
    repoRoot: repoA,
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1
  };
  const pWaiting = {
    pipelineId: "p_waiting",
    chatId: "c",
    title: "Waiting user",
    summary: "",
    status: "waiting_user",
    projectPath: repoA,
    repoRoot: repoA,
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1
  };
  const pWorktree = {
    pipelineId: "p_wt",
    chatId: "c",
    title: "Worktree migrated",
    summary: "",
    status: "active",
    projectPath: wtA,
    repoRoot: repoA,
    worktreePath: wtA,
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1
  };
  const pReadonly = {
    pipelineId: "p_ro",
    chatId: "c",
    title: "Readonly research",
    summary: "",
    status: "active",
    defaultMode: "readonly",
    projectPath: repoA,
    repoRoot: repoA,
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1
  };
  const pDoneIdle = {
    pipelineId: "p_done_idle",
    chatId: "c",
    title: "Done idle",
    summary: "",
    status: "done",
    projectPath: repoA,
    repoRoot: repoA,
    createdAt: 1,
    updatedAt: 1,
    lastActivityAt: 1
  };

  // Rule 1: done pipeline with live working write worker STILL occupies!
  const tDoneWorking = {
    taskId: "t_dw",
    address: "a1",
    name: null,
    projectPath: repoA,
    provider: "omp",
    status: "working",
    rawState: "working",
    terminalState: "live",
    createdAt: 1,
    pipelineId: "p_done_working",
    mode: "write"
  };
  const occ1 = checkDirWriteOccupancy(repoA, [pDoneWorking], [tDoneWorking], {}, "p_new");
  assert.equal(occ1.occupied, true);
  assert.equal(occ1.conflictingPipelines[0].pipelineId, "p_done_working");

  // Rule 2: waiting_user with finished write worker STILL occupies (uncommitted WIP).
  const tWaitFinished = {
    ...tDoneWorking,
    taskId: "t_wf",
    pipelineId: "p_waiting",
    status: "done",
    terminalState: "finished"
  };
  const occ2 = checkDirWriteOccupancy(repoA, [pWaiting], [tWaitFinished], {}, "p_new");
  assert.equal(occ2.occupied, true);
  assert.equal(occ2.conflictingPipelines[0].pipelineId, "p_waiting");

  // Worktree-migrated pipeline with retired old task in repoA does NOT occupy repoA!
  const tOldRetired = {
    ...tDoneWorking,
    taskId: "t_old",
    pipelineId: "p_wt",
    status: "stopped",
    terminalState: "finished"
  };
  const retiredMap = { t_old: { retiredAt: 10, supersededByTaskId: "t_wt", reason: "worktree_migrated" } };
  const occWt = checkDirWriteOccupancy(repoA, [pWorktree], [tOldRetired], retiredMap, "p_new");
  assert.equal(occWt.occupied, false);

  // Readonly pipeline never occupies.
  const tRo = { ...tDoneWorking, taskId: "t_ro", pipelineId: "p_ro", mode: "readonly" };
  const occRo = checkDirWriteOccupancy(repoA, [pReadonly], [tRo], {}, "p_new");
  assert.equal(occRo.occupied, false);

  // Rule 3: Orphan live working write worker occupies.
  const tOrphan = { ...tDoneWorking, taskId: "t_orphan", pipelineId: undefined };
  const occOrphan = checkDirWriteOccupancy(repoA, [], [tOrphan], {}, "p_new");
  assert.equal(occOrphan.occupied, true);
  assert.deepEqual(occOrphan.conflictingOrphanTasks.map((t) => t.taskId), ["t_orphan"]);

  // Lazy eviction query finds done/archived idle live write worker on repoA.
  const tDoneIdle = {
    ...tDoneWorking,
    taskId: "t_di",
    pipelineId: "p_done_idle",
    status: "idle",
    terminalState: "live"
  };
  const occDoneIdle = checkDirWriteOccupancy(repoA, [pDoneIdle], [tDoneIdle], {}, "p_new");
  assert.equal(occDoneIdle.occupied, false);
  const evictable = findEvictableIdleWriteWorkers(repoA, [pDoneIdle], [tDoneIdle], "p_new");
  assert.deepEqual(evictable.map((t) => t.taskId), ["t_di"]);
});

test("real git worktree probe (unborn/dirty), creation under <panelHome>/worktrees, and dirty deletion guard", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arp-wt-test-"));
  const repoDir = path.join(root, "sample-repo");
  const panelHome = path.join(root, "panel-home");
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(panelHome, { recursive: true });
  try {
    execFileSync("git", ["init", "-q", repoDir]);
    execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);

    const unbornProbe = await probeRepoForConflict(repoDir);
    assert.equal(unbornProbe.isGitRepo, true);
    assert.equal(unbornProbe.hasUnbornHead, true);

    fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n", "utf8");
    execFileSync("git", ["-C", repoDir, "add", "README.md"]);
    execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);

    const cleanProbe = await probeRepoForConflict(repoDir);
    assert.equal(cleanProbe.hasUnbornHead, false);
    assert.equal(cleanProbe.hasDirtyWorkingTree, false);

    // Dirty check
    fs.writeFileSync(path.join(repoDir, "dirty.txt"), "wip\n", "utf8");
    const dirtyProbe = await probeRepoForConflict(repoDir);
    assert.equal(dirtyProbe.hasDirtyWorkingTree, true);
    fs.unlinkSync(path.join(repoDir, "dirty.txt"));

    // Create worktree under <panelHome>/worktrees/sample-repo-p_abc
    const created = await createPipelineWorktree(panelHome, cleanProbe.repoRoot, "p_abc");
    assert.ok(created.worktreePath.includes(path.join("worktrees", "sample-repo-p_abc")));
    assert.equal(created.branch, "arp/p_abc");
    assert.equal(fs.existsSync(created.worktreePath), true);

    // Make worktree dirty -> MUST refuse removal (never --force).
    fs.writeFileSync(path.join(created.worktreePath, "uncommitted.txt"), "keep me\n", "utf8");
    const refused = await removePipelineWorktree(cleanProbe.repoRoot, created.worktreePath, created.branch);
    assert.equal(refused.removed, false);
    assert.ok(refused.warning?.includes("uncommitted"));
    assert.equal(fs.existsSync(created.worktreePath), true);

    // Clean worktree -> removes cleanly.
    fs.unlinkSync(path.join(created.worktreePath, "uncommitted.txt"));
    const removed = await removePipelineWorktree(cleanProbe.repoRoot, created.worktreePath, created.branch);
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(created.worktreePath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("route turn guard, deduplication, contextPrefix, retired worker rejection, and queuedAction cleanup", async () => {
  const panelHome = fs.mkdtempSync(path.join(os.tmpdir(), "arp-route-"));
  const chatId = "chat-route-test";
  activeTracker = {
    isDaemonAvailable: () => true,
    getTerminals: () => [],
    refresh: async () => undefined
  };
  try {
    const p1 = await createPipeline(panelHome, chatId, { title: "Fix login timeout" });
    assert.equal(p1.status, "active");

    // Non-user turn MUST reject request_pipeline_route.
    setChatTurnContext(chatId, { currentTurnKind: "pipeline_event", lastUserMessage: { id: "m1", text: "old" } });
    await assert.rejects(
      () => requestPipelineRoute(panelHome, chatId, { original_text: "old", reason: "ambiguous", candidates: [p1.pipelineId] }),
      /only allowed during a user message turn/i
    );

    // User turn succeeds and repeated calls deduplicate to 1 pending route card.
    setChatTurnContext(chatId, { currentTurnKind: "user", lastUserMessage: { id: "m2", text: "use option B" } });
    const r1 = await requestPipelineRoute(panelHome, chatId, {
      original_text: "use option B",
      reason: "ambiguous",
      candidates: [p1.pipelineId]
    });
    const r2 = await requestPipelineRoute(panelHome, chatId, {
      original_text: "use option B",
      reason: "still ambiguous",
      candidates: [p1.pipelineId]
    });
    assert.equal(r1.decisionId, r2.decisionId);
    const store = loadPipelineStore(panelHome, chatId);
    assert.equal(store.pendingDecisions.filter((d) => d.kind === "route").length, 1);

    // Replay prefix carries verbatim originalText and forbids recursive request_pipeline_route.
    const routeDec = store.pendingDecisions[0];
    const replayPrefix = buildRouteDecisionReplayPrefix({
      decision: routeDec,
      action: "select_pipeline",
      targetPipeline: p1
    });
    assert.ok(replayPrefix.includes("use option B"));
    assert.ok(replayPrefix.includes("Do NOT call request_pipeline_route again"));

    // Context prefix stays bounded and reflects pinned pipeline.
    const ctx = buildPipelineContextPrefix({
      pipelines: [p1],
      tasks: [],
      pinnedPipelineId: p1.pipelineId
    });
    assert.ok(ctx.includes(`[Pinned Pipeline: ${p1.pipelineId}]`));
    assert.ok(ctx.length <= 1500);

    // findLatestRealUserMessage ignores pipeline_event system entries.
    const latestUser = findLatestRealUserMessage([
      { id: "u1", role: "user", text: "first", timestamp: 1 },
      { id: "s1", role: "system", text: "worker done", messageKind: "pipeline_event", timestamp: 2 }
    ]);
    assert.deepEqual(latestUser, { id: "u1", text: "first" });

    // Retired worker is immediately rejected by sendPipelineTask with supersededByTaskId.
    await mutatePipelineStore(panelHome, chatId, (draft) => {
      draft.retiredTasksById["t_old"] = {
        retiredAt: Date.now(),
        supersededByTaskId: "t_new",
        reason: "worktree_migrated"
      };
      const target = draft.pipelines.find((p) => p.pipelineId === p1.pipelineId);
      target.status = "queued";
      target.queuedAction = {
        action: { kind: "send_task", taskId: "t_new", text: "hi", effectiveDir: "/repo", repoRoot: "/repo" },
        effectiveDir: "/repo",
        waitingOnPipelineIds: [],
        enqueuedAt: Date.now()
      };
    });
    const sendRes = await sendPipelineTask({
      chatId,
      panelHome,
      taskId: "t_old",
      text: "follow up"
    });
    assert.equal(sendRes.ok, false);
    assert.equal(sendRes.error, "worker_retired");
    assert.equal(sendRes.supersededByTaskId, "t_new");

    // update_pipeline leaving queued MUST clear queuedAction.
    await updatePipeline(panelHome, chatId, { pipeline_id: p1.pipelineId, status: "done" });
    const afterDone = loadPipelineStore(panelHome, chatId);
    assert.equal(afterDone.pipelines[0].queuedAction, undefined);

    // Per-chat write mutex serializes concurrent async operations cleanly.
    const order = [];
    await Promise.all([
      withChatDispatchMutex(chatId, async () => {
        order.push("start1");
        await new Promise((r) => setTimeout(r, 25));
        order.push("end1");
      }),
      withChatDispatchMutex(chatId, async () => {
        order.push("start2");
        order.push("end2");
      })
    ]);
    assert.deepEqual(order, ["start1", "end1", "start2", "end2"]);
  } finally {
    clearChatTurnContext(chatId);
    fs.rmSync(panelHome, { recursive: true, force: true });
  }
});

test("P1-1 & P1-2 & P1-5 & P2-9: Watcher preserves follow-ups when daemon offline, fires same-status newer-ts wakeups, prunes late-loaded wakeupEventIds, and auto-discovers on restart", async () => {
  const panelHome = fs.mkdtempSync(path.join(os.tmpdir(), "arp-watcher-"));
  const chatId = "chat-watcher-1";
  let daemonAvailable = false;
  let terminals = [];
  const sentTerminalCalls = [];

  activeTracker = {
    isDaemonAvailable: () => daemonAvailable,
    getTerminals: () => terminals,
    refresh: async () => undefined,
    onDidChange: () => ({ dispose() {} }),
    client: {
      call: async (method, args) => {
        sentTerminalCalls.push({ method, args });
        return {};
      },
      readTerminal: async () => ({ text: "worker output line" })
    }
  };

  const watcher = new PipelineWatcher();
  try {
    const p1 = await createPipeline(panelHome, chatId, { title: "Watcher Pipeline" });
    await mutatePipelineStore(panelHome, chatId, (draft) => {
      draft.pendingFollowUpsByTaskId["t1"] = [
        { id: "fu_1", text: "keep me safe during outage", createdAt: Date.now() }
      ];
    });

    // P1-1: While Herdr daemon is temporarily unavailable, Watcher MUST NOT pop follow-ups as dead-letter!
    await watcher.reconcileChat(panelHome, chatId);
    let store = loadPipelineStore(panelHome, chatId);
    assert.equal(store.pendingFollowUpsByTaskId["t1"]?.length, 1);
    assert.equal(store.pendingWakeups.length, 0);

    // Daemon comes back with t1 live+idle at status_ms=1000 -> baseline was established; now deliver follow-up!
    daemonAvailable = true;
    terminals = [
      makeTerm(chatId, "t1", {
        address: "addr-t1",
        state: "live",
        status: { state: "idle" },
        status_ms: 1000,
        labels: {
          [DISPATCH_LABEL_CHAT]: chatId,
          [DISPATCH_LABEL_TASK]: "t1",
          [DISPATCH_LABEL_PROVIDER]: "omp",
          [DISPATCH_LABEL_PROJECT]: panelHome,
          [DISPATCH_LABEL_PIPELINE]: p1.pipelineId,
          [DISPATCH_LABEL_MODE]: "write"
        }
      })
    ];
    await watcher.reconcileChat(panelHome, chatId);
    store = loadPipelineStore(panelHome, chatId);
    assert.equal(store.pendingFollowUpsByTaskId["t1"], undefined);
    assert.equal(sentTerminalCalls.some((c) => c.method === "terminal.send"), true);

    // P1-2: Same status ("idle") with a NEWER status_ms (2000) MUST trigger a wakeup!
    terminals = [
      {
        ...terminals[0],
        status: { state: "idle" },
        status_ms: 2000
      }
    ];
    await watcher.reconcileChat(panelHome, chatId);
    store = loadPipelineStore(panelHome, chatId);
    assert.equal(store.pendingWakeups.length, 1);
    const firstWakeupId = store.pendingWakeups[0].id;

    // A second same-status idle completion with status_ms=3000 ALSO triggers a second wakeup!
    terminals = [
      {
        ...terminals[0],
        status: { state: "idle" },
        status_ms: 3000
      }
    ];
    await watcher.reconcileChat(panelHome, chatId);
    store = loadPipelineStore(panelHome, chatId);
    assert.equal(store.pendingWakeups.length, 2);
    const secondWakeupId = store.pendingWakeups[1].id;

    // P1-5: Panel binds BEFORE history loads (returns empty deliveredIds), then thread loads firstWakeupId
    // BEFORE panel goes online & flushWakeups runs -> ONLY secondWakeupId may be delivered!
    let loadedIds = new Set();
    let panelOnline = false;
    const deliveredBatches = [];
    watcher.bindPanel({
      chatId,
      panelHome,
      getState: () => ({
        online: panelOnline,
        isRunning: false,
        isConnecting: false,
        currentTurnKind: "idle",
        hasPendingHighPrioritySend: false
      }),
      onStateChanged: () => {},
      deliverWakeupBatch: async (batch) => {
        deliveredBatches.push(batch);
        return true;
      },
      getDeliveredWakeupIds: () => loadedIds
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(deliveredBatches.length, 0);

    // Simulate async reloadExternalStore finishing with firstWakeupId already persisted on disk.
    loadedIds = new Set([firstWakeupId]);
    panelOnline = true;
    await watcher.flushWakeups(panelHome, chatId);
    assert.equal(deliveredBatches.length, 1);
    assert.deepEqual(deliveredBatches[0].wakeupEventIds, [secondWakeupId]);
    assert.equal(loadPipelineStore(panelHome, chatId).pendingWakeups.length, 0);

    // P2-9: Extension restart discovers persisted active chats automatically.
    const discovered = discoverPersistedPipelineChats(panelHome);
    assert.ok(discovered.some((entry) => entry.chatId === chatId));
  } finally {
    watcher.dispose();
    fs.rmSync(panelHome, { recursive: true, force: true });
  }
});

test("P1-3 & P1-4 & P2-6 & P2-8: Conflict Cancel cleanup, queuedAction preservation & failure wakeup, worktree rollback, and stopPipeline worktree reset", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arp-conflict-e2e-"));
  const repoDir = path.join(root, "repo");
  const panelHome = path.join(root, "panel-home");
  const chatId = "chat-conflict-e2e";
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(panelHome, { recursive: true });
  execFileSync("git", ["init", "-q", repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repoDir, "README.md"), "init\n", "utf8");
  execFileSync("git", ["-C", repoDir, "add", "README.md"]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);

  let terminals = [];
  activeTracker = {
    isDaemonAvailable: () => true,
    getTerminals: () => terminals,
    refresh: async () => undefined,
    onDidChange: () => ({ dispose() {} }),
    client: {
      call: async (method, args) => {
        if (method === "terminal.kill") {
          terminals = terminals.map((t) =>
            t.address === args.terminal ? { ...t, state: "finished", finished_ms: Date.now() } : t
          );
        }
        return {};
      },
      readTerminal: async () => ({ text: "" })
    }
  };

  const watcher = new PipelineWatcher();
  try {
    // Pipeline 1 occupies repoDir with a live working write worker.
    const p1 = await createPipeline(panelHome, chatId, { title: "Blocker P1", project_path: repoDir });
    terminals = [
      makeTerm(chatId, "t_p1", {
        address: "addr-p1",
        cwd: repoDir,
        state: "live",
        status: { state: "working" },
        labels: {
          [DISPATCH_LABEL_CHAT]: chatId,
          [DISPATCH_LABEL_TASK]: "t_p1",
          [DISPATCH_LABEL_PROVIDER]: "omp",
          [DISPATCH_LABEL_PROJECT]: repoDir,
          [DISPATCH_LABEL_PIPELINE]: p1.pipelineId,
          [DISPATCH_LABEL_MODE]: "write"
        }
      })
    ];

    // P1-3a: Conflict without pipelineId creates placeholder -> Cancel MUST remove placeholder pipeline!
    const cPlaceholder = await dispatchPipelineTask(
      { projectPath: repoDir, prompt: "no pipeline", mode: "write" },
      chatId,
      panelHome
    );
    assert.equal(cPlaceholder.status, "conflict_pending");
    await resolveDecision(panelHome, chatId, cPlaceholder.decisionId, { action: "cancel" });
    let store = loadPipelineStore(panelHome, chatId);
    assert.equal(store.pipelines.some((p) => p.pipelineId === cPlaceholder.pipelineId), false);

    // P1-3b: Conflict on an existing "done" pipeline -> Cancel MUST restore status back to "done"!
    const p2 = await createPipeline(panelHome, chatId, { title: "Existing P2", project_path: repoDir });
    await updatePipeline(panelHome, chatId, { pipeline_id: p2.pipelineId, status: "done" });
    const cExisting = await dispatchPipelineTask(
      { pipelineId: p2.pipelineId, projectPath: repoDir, prompt: "conflict task", mode: "write" },
      chatId,
      panelHome
    );
    assert.equal(cExisting.status, "conflict_pending");
    assert.equal(
      loadPipelineStore(panelHome, chatId).pipelines.find((p) => p.pipelineId === p2.pipelineId)?.status,
      "waiting_user"
    );
    await resolveDecision(panelHome, chatId, cExisting.decisionId, { action: "cancel" });
    assert.equal(
      loadPipelineStore(panelHome, chatId).pipelines.find((p) => p.pipelineId === p2.pipelineId)?.status,
      "done"
    );

    // P2-6: dispatch_task worktree launch failure MUST rollback worktree and keep PendingDecision with lastError!
    const cWtFail = await dispatchPipelineTask(
      { pipelineId: p2.pipelineId, projectPath: repoDir, prompt: "wt fail test", mode: "write" },
      chatId,
      panelHome
    );
    launchCommandOverride = async () => ({ launched: false });
    const wtFailRes = await resolveDecision(panelHome, chatId, cWtFail.decisionId, { action: "worktree" });
    launchCommandOverride = undefined;
    assert.equal(wtFailRes.ok, false);
    store = loadPipelineStore(panelHome, chatId);
    const keptDecision = store.pendingDecisions.find((d) => d.decisionId === cWtFail.decisionId);
    assert.ok(keptDecision, "decision must remain on launch failure");
    assert.ok(keptDecision.lastError?.includes("Failed to launch"));
    const p2AfterFail = store.pipelines.find((p) => p.pipelineId === p2.pipelineId);
    assert.equal(p2AfterFail?.worktreePath, undefined);
    await resolveDecision(panelHome, chatId, cWtFail.decisionId, { action: "cancel" });

    // P2-8: stopPipeline(removeWorktree: true) resets projectPath = repoRoot even when worktree dir was deleted manually.
    const cWtOk = await dispatchPipelineTask(
      { pipelineId: p2.pipelineId, projectPath: repoDir, prompt: "wt ok test", mode: "write" },
      chatId,
      panelHome
    );
    const wtOkRes = await resolveDecision(panelHome, chatId, cWtOk.decisionId, { action: "worktree" });
    assert.equal(wtOkRes.ok, true);
    const p2WithWt = loadPipelineStore(panelHome, chatId).pipelines.find((p) => p.pipelineId === p2.pipelineId);
    assert.ok(p2WithWt?.worktreePath);
    const stopRes = await stopPipeline(panelHome, chatId, {
      pipelineId: p2.pipelineId,
      removeWorktree: true
    });
    assert.equal(stopRes.worktreeRemoved, true);
    const p2Stopped = loadPipelineStore(panelHome, chatId).pipelines.find((p) => p.pipelineId === p2.pipelineId);
    assert.equal(p2Stopped?.worktreePath, undefined);
    assert.equal(p2Stopped?.projectPath, p2Stopped?.repoRoot);

    // P1-4a & P1-4b: Queued pipeline rejects concurrent send_task without wiping queuedAction,
    // and Watcher emits error wakeup + blocked status when released queued send_task is unresumable.
    const p3 = await createPipeline(panelHome, chatId, { title: "Queued P3", project_path: repoDir });
    const tDeadNoRef = makeTerm(chatId, "t_p3", {
      address: "addr-p3",
      cwd: repoDir,
      state: "finished",
      finished_ms: 500,
      labels: {
        [DISPATCH_LABEL_CHAT]: chatId,
        [DISPATCH_LABEL_TASK]: "t_p3",
        [DISPATCH_LABEL_PROVIDER]: "omp",
        [DISPATCH_LABEL_PROJECT]: repoDir,
        [DISPATCH_LABEL_PIPELINE]: p3.pipelineId,
        [DISPATCH_LABEL_MODE]: "write"
      }
    });
    terminals.push(tDeadNoRef);
    await mutatePipelineStore(panelHome, chatId, (draft) => {
      const target = draft.pipelines.find((p) => p.pipelineId === p3.pipelineId);
      target.status = "queued";
      target.queuedAction = {
        action: {
          kind: "send_task",
          taskId: "t_p3",
          text: "queued follow-up",
          effectiveDir: repoDir,
          repoRoot: repoDir
        },
        effectiveDir: repoDir,
        waitingOnPipelineIds: [p1.pipelineId],
        enqueuedAt: Date.now()
      };
    });

    // Concurrent send_task while queued must NOT silently wipe queuedAction.
    const concurrentSend = await sendPipelineTask({
      chatId,
      panelHome,
      taskId: "t_p3",
      text: "another message"
    });
    assert.equal(concurrentSend.ok, false);
    assert.equal(concurrentSend.error, "pipeline_has_queued_action");
    assert.ok(loadPipelineStore(panelHome, chatId).pipelines.find((p) => p.pipelineId === p3.pipelineId)?.queuedAction);

    // Release blocker p1 -> Watcher tries to execute queued send_task on dead unresumable t_p3 ->
    // MUST mark p3 "blocked" and write an error wakeup instead of silently discarding queuedAction!
    await stopPipeline(panelHome, chatId, { pipelineId: p1.pipelineId });
    await watcher.reconcileChat(panelHome, chatId);
    store = loadPipelineStore(panelHome, chatId);
    const p3After = store.pipelines.find((p) => p.pipelineId === p3.pipelineId);
    assert.equal(p3After?.status, "blocked");
    assert.ok(store.pendingWakeups.some((w) => w.pipelineId === p3.pipelineId && w.status === "error"));
  } finally {
    launchCommandOverride = undefined;
    watcher.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("dispatchPipelineTask without pipelineId auto-creates a pipeline and Watcher wakes coordinator even on immediate settle", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arp-auto-pipe-"));
  const panelHome = path.join(root, "panel-home");
  const repoDir = path.join(root, "repo-auto");
  fs.mkdirSync(repoDir, { recursive: true });
  const chatId = "chat-auto-pipe";
  const terminals = [];
  let launchedLabels;
  const previousTracker = activeTracker;

  activeTracker = {
    isDaemonAvailable: () => true,
    getTerminals: () => terminals.slice(),
    refresh: async () => undefined,
    onDidChange: () => ({ dispose() {} }),
    killTerminal: async () => undefined,
    sendText: async () => undefined
  };

  const watcher = new PipelineWatcher();
  watcher.start();

  // Simulate a fast worker that finishes immediately upon launch (before the first reconcile reads it).
  launchCommandOverride = async (opts) => {
    launchedLabels = opts.labels;
    const taskId = opts.labels?.[DISPATCH_LABEL_TASK] ?? "auto";
    const addr = `term-${taskId}`;
    terminals.push(
      makeTerm(chatId, taskId, {
        address: addr,
        name: opts.name,
        cwd: opts.cwd,
        state: "finished",
        finished_ms: 2500,
        status: { state: "done" },
        labels: opts.labels
      })
    );
    return { launched: true, prefillAddress: addr };
  };

  try {
    const launched = await dispatchPipelineTask(
      { projectPath: repoDir, prompt: "check v2.56 release status", provider: "omp", mode: "readonly", name: "check-release" },
      chatId,
      panelHome
    );
    assert.equal(typeof launched.pipelineId, "string");
    assert.ok(launched.pipelineId.startsWith("p_"));
    assert.equal(launchedLabels?.[DISPATCH_LABEL_PIPELINE], launched.pipelineId);

    // Reconcile and verify the fast-settled worker was NOT swallowed by first-baseline init.
    await watcher.reconcileChat(panelHome, chatId);
    const store = loadPipelineStore(panelHome, chatId);
    const created = store.pipelines.find((p) => p.pipelineId === launched.pipelineId);
    assert.ok(created, "auto-created pipeline must be persisted");
    assert.equal(created.title, "check-release");
    assert.equal(created.activeWorkerId, launched.taskId);
    assert.equal(created.defaultMode, "readonly");
    const initialWakeups = store.pendingWakeups.filter(
      (w) => w.pipelineId === launched.pipelineId && w.taskId === launched.taskId && w.status === "done"
    );
    assert.equal(initialWakeups.length, 1, "Watcher must queue exactly one wakeup event");

    // Round-2 regression: if reconcileChat ALREADY observed a fast worker settled without a raw
    // timestamp (turn:seq fallback) BEFORE dispatch_launched fires, dispatch_launched MUST NOT
    // clobber prevObsByTaskId and trigger a duplicate wakeup.
    launchCommandOverride = async (opts) => {
      const taskId = opts.labels?.[DISPATCH_LABEL_TASK] ?? "fast-no-ts";
      const addr = `term-${taskId}`;
      terminals.push(
        makeTerm(chatId, taskId, {
          address: addr,
          name: opts.name,
          cwd: opts.cwd,
          state: "finished",
          finished_ms: undefined,
          status: { state: "done" },
          status_ms: undefined,
          labels: opts.labels
        })
      );
      // Force an early reconcile pass right inside launch (before dispatch_launched notifies).
      await watcher.reconcileChat(panelHome, chatId);
      return { launched: true, prefillAddress: addr };
    };
    const fastNoTs = await dispatchPipelineTask(
      { pipelineId: launched.pipelineId, projectPath: repoDir, prompt: "fast no-ts", provider: "omp", mode: "readonly" },
      chatId,
      panelHome
    );
    await watcher.reconcileChat(panelHome, chatId);
    const fastWakeups = loadPipelineStore(panelHome, chatId).pendingWakeups.filter(
      (w) => w.taskId === fastNoTs.taskId && w.status === "done"
    );
    assert.equal(fastWakeups.length, 1, "dispatch_launched must not clobber already-observed settlement into a duplicate turn:seq wakeup");

    // Failed launch on auto-created pipeline must roll back and leave no orphan pipeline.
    launchCommandOverride = async () => {
      throw new Error("boom");
    };
    await assert.rejects(
      () => dispatchPipelineTask({ projectPath: repoDir, prompt: "should fail", provider: "omp", mode: "readonly" }, chatId, panelHome),
      /boom/
    );
    assert.equal(loadPipelineStore(panelHome, chatId).pipelines.length, 1);
  } finally {
    launchCommandOverride = undefined;
    activeTracker = previousTracker;
    watcher.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ensureLongChatWorkspace upgrades unedited legacy AGENTS.md and preserves custom user edits", () => {
  const { ensureLongChatWorkspace, shouldUpgradeLongChatAgentsMd } = require("../out/acp/newSession.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arp-agents-upgrade-"));
  try {
    // 1. Fresh workspace seeds v2 marker + sha256.
    const ws = ensureLongChatWorkspace(root);
    const agentsPath = path.join(ws, "AGENTS.md");
    const seeded = fs.readFileSync(agentsPath, "utf8");
    assert.match(seeded, /^<!-- agent-resume-long-chat-agents:v2 sha256:[0-9a-f]{64} -->/);
    assert.equal(seeded.includes("wait_task({"), false);
    assert.equal(shouldUpgradeLongChatAgentsMd(seeded), false);

    // 2. Unedited v2.56.0 template (with real backticks) auto-upgrades to v2.
    const legacyV256 = execFileSync("git", ["show", "9b14ca3d:apps/extension/src/acp/newSession.ts"], {
      cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../.."),
      encoding: "utf8"
    });
    const m256 = legacyV256.match(/const LONG_CHAT_AGENTS_MD = `([\s\S]*?)\n`;/);
    assert.ok(m256);
    const unedited256 = m256[1].replace(/\\`/g, "`").replace(/\\\$/g, "$");
    fs.writeFileSync(agentsPath, `${unedited256}\n`, "utf8");
    assert.equal(shouldUpgradeLongChatAgentsMd(unedited256), true);
    ensureLongChatWorkspace(root);
    assert.equal(fs.readFileSync(agentsPath, "utf8"), seeded);

    // 3. Unedited v2.55.0 template (d770a2aa) auto-upgrades to v2.
    const legacyV255 = execFileSync("git", ["show", "d770a2aa:apps/extension/src/acp/newSession.ts"], {
      cwd: path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../.."),
      encoding: "utf8"
    });
    const m255 = legacyV255.match(/const LONG_CHAT_AGENTS_MD = `([\s\S]*?)\n`;/);
    assert.ok(m255);
    const unedited255 = m255[1].replace(/\\`/g, "`").replace(/\\\$/g, "$");
    fs.writeFileSync(agentsPath, `${unedited255}\n`, "utf8");
    assert.equal(shouldUpgradeLongChatAgentsMd(unedited255), true);
    ensureLongChatWorkspace(root);
    assert.equal(fs.readFileSync(agentsPath, "utf8"), seeded);

    // 4. User-edited legacy file (even with wait_task intact) is NEVER overwritten.
    const userEditedLegacy = `${unedited255}\n\n## My custom rule\nAlways speak Japanese.\n`;
    fs.writeFileSync(agentsPath, userEditedLegacy, "utf8");
    assert.equal(shouldUpgradeLongChatAgentsMd(userEditedLegacy), false);
    ensureLongChatWorkspace(root);
    assert.equal(fs.readFileSync(agentsPath, "utf8"), userEditedLegacy);

    // 5. User-edited marker-versioned older file is NEVER overwritten.
    const userEditedMarker = "<!-- agent-resume-long-chat-agents:v1 sha256:0000000000000000000000000000000000000000000000000000000000000000 -->\n# Custom\n";
    assert.equal(shouldUpgradeLongChatAgentsMd(userEditedMarker), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
