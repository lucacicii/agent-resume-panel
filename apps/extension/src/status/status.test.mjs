import assert from "node:assert/strict";
import test from "node:test";
import { AcpStatusTracker } from "../../out/status/acpStatusTracker.js";
import {
  extractHerdrAcpTerminalMeta,
  formatProgressText,
  herdrAcpTerminalToRuntimeStatus,
  herdrMatchToRuntimeStatus,
  highestRuntimeState,
  mapHerdrAgentState,
  normalizeHerdrProgress,
  summarizeActiveEntries
} from "../../out/status/types.js";

test("mapHerdrAgentState distinguishes blocked vs error and maps active states", () => {
  assert.equal(mapHerdrAgentState("blocked"), "needs_input");
  assert.equal(mapHerdrAgentState("error"), "error");
  assert.equal(mapHerdrAgentState("working"), "working");
  assert.equal(mapHerdrAgentState("done"), "done");
  assert.equal(mapHerdrAgentState("idle"), "idle");
  assert.equal(mapHerdrAgentState(undefined), "idle");
});

test("highestRuntimeState follows needs_input > error > working > done > idle", () => {
  assert.equal(highestRuntimeState(["idle", "done", "working"]), "working");
  assert.equal(highestRuntimeState(["working", "error", "done"]), "error");
  assert.equal(highestRuntimeState(["error", "needs_input", "working"]), "needs_input");
  assert.equal(highestRuntimeState(["inactive"]), undefined);
});

test("herdrMatchToRuntimeStatus converts live, recorded, unlinked and normalizes progress", () => {
  const live = herdrMatchToRuntimeStatus(
    { kind: "live", address: "t1", agentState: "working", statusMsg: "running tests" },
    { status: { state: "working", progress: 0.45 }, status_ms: 1000, created_ms: 900 }
  );
  assert.equal(live.state, "working");
  assert.equal(live.detail, "running tests");
  assert.deepEqual(live.progress, { percent: 45 });
  assert.equal(formatProgressText(live.progress), "45%");

  const recorded = herdrMatchToRuntimeStatus({ kind: "recorded", address: "t2" });
  assert.equal(recorded.state, "inactive");
  assert.equal(recorded.sourceMeta.kind, "recorded");

  assert.deepEqual(normalizeHerdrProgress(72.6), { percent: 73 });
  assert.equal(normalizeHerdrProgress(-1), undefined);
});

test("AcpStatusTracker tracks full lifecycle, unread done, permission wait, and deduplicates chunks", () => {
  const tracker = new AcpStatusTracker();
  let emitCount = 0;
  tracker.onDidChange(() => {
    emitCount += 1;
  });

  tracker.registerPanel({
    chatId: "c1",
    title: "Fix bug",
    provider: "claude",
    projectPath: "/repo",
    panelVisible: false
  });
  tracker.bindAcpSession("c1", "acp-s1");

  tracker.setConnecting("c1");
  assert.equal(tracker.resolveByChatId("c1")?.state, "working");
  assert.equal(tracker.resolveByChatId("c1")?.phase, "connecting");

  tracker.setReady("c1");
  assert.equal(tracker.resolveByChatId("c1")?.state, "idle");

  tracker.setTurnStarted("c1");
  const countBeforeChunks = emitCount;
  tracker.setTurnActivity("c1", { phase: "replying" });
  tracker.setTurnActivity("c1", { phase: "replying" });
  tracker.setTurnActivity("c1", { phase: "replying" });
  assert.equal(emitCount, countBeforeChunks + 1, "identical activity updates do not spam listeners");

  tracker.setTurnActivity("c1", { phase: "tool", detail: "npm test", progress: { completed: 2, total: 5 } });
  assert.equal(formatProgressText(tracker.resolveByChatId("c1")?.progress), "2/5");

  // Permission request pauses turn in needs_input, then restores working
  tracker.markPermissionPending("acp-s1", "Run shell command");
  assert.equal(tracker.resolveByChatId("c1")?.state, "needs_input");
  assert.equal(tracker.resolveByChatId("c1")?.detail, "Run shell command");

  tracker.clearPermissionPending("acp-s1");
  assert.equal(tracker.resolveByChatId("c1")?.state, "working");
  assert.equal(tracker.resolveByChatId("c1")?.detail, "npm test");

  // Background completion -> unread done; focusing panel clears to idle
  tracker.setTurnCompleted("c1", "end_turn");
  assert.equal(tracker.resolveByChatId("c1")?.state, "done");

  tracker.setPanelActive("c1", true);
  assert.equal(tracker.resolveByChatId("c1")?.state, "idle");

  // Visible panel completion goes straight to idle
  tracker.setTurnStarted("c1");
  tracker.setTurnCompleted("c1", "end_turn");
  assert.equal(tracker.resolveByChatId("c1")?.state, "idle");

  // Refusal / max_tokens -> error
  tracker.setTurnStarted("c1");
  tracker.setTurnCompleted("c1", "refusal");
  assert.equal(tracker.resolveByChatId("c1")?.state, "error");
  assert.equal(tracker.resolveByChatId("c1")?.detail, "refusal");

  // Cancelled -> idle
  tracker.setTurnStarted("c1");
  tracker.setTurnCompleted("c1", "cancelled");
  assert.equal(tracker.resolveByChatId("c1")?.state, "idle");

  const summary = summarizeActiveEntries(tracker.getActiveEntries());
  assert.equal(summary.totalActive, 1);
  assert.equal(summary.idle, 1);

  tracker.unregisterPanel("c1");
  assert.equal(tracker.resolveByChatId("c1"), undefined);
});

test("herdrAcpTerminalToRuntimeStatus maps background Herdr-hosted ACP status for closed panels", () => {
  const blocked = herdrAcpTerminalToRuntimeStatus(
    {
      status: { state: "blocked", app: "claude", progress: 60 },
      status_ms: 2000,
      created_ms: 1000,
      labels: { "arp.acp.chat_id": "chat-42", "arp.acp.session_id": "acp-99" }
    },
    "chat-42"
  );
  assert.equal(blocked.source, "acp");
  assert.equal(blocked.state, "needs_input");
  assert.deepEqual(blocked.progress, { percent: 60 });
  assert.equal(blocked.sourceMeta.source, "acp");
  if (blocked.sourceMeta.source === "acp") {
    assert.equal(blocked.sourceMeta.chatId, "chat-42");
    assert.equal(blocked.sourceMeta.acpSessionId, "acp-99");
    assert.equal(blocked.sourceMeta.panelVisible, false);
  }
});

test("extractHerdrAcpTerminalMeta recovers real chatId/provider/sock/cwd from arp-acp argv when labels were overwritten", () => {
  const meta = extractHerdrAcpTerminalMeta({
    argv: [
      "node",
      "/ext/out/arp-acp.cjs",
      "--chat-id",
      "48433bec-bf73-4ea8-a7de-dd772148014b",
      "--provider",
      "omp",
      "--cwd",
      "/Users/lucas/wz/GitHub/agent-resume-panel",
      "--panel-home",
      "/Users/lucas/.agent-resume-panel",
      "--socket",
      "/Users/lucas/.agent-resume-panel/acp/run/48433bec-bf73-4ea8-a7de-dd772148014b.sock"
    ],
    labels: {
      "arp.acp.chat_id": "real-chat-1",
      "arp.acp.provider": "codex",
      "arp.acp.session_id": "real-sess-1",
      "arp.acp.sock": "/tmp/fake/real-chat-1.sock"
    }
  });
  assert.deepEqual(meta, {
    chatId: "48433bec-bf73-4ea8-a7de-dd772148014b",
    provider: "omp",
    socketPath: "/Users/lucas/.agent-resume-panel/acp/run/48433bec-bf73-4ea8-a7de-dd772148014b.sock",
    acpSessionId: undefined,
    panelHome: "/Users/lucas/.agent-resume-panel",
    cwd: "/Users/lucas/wz/GitHub/agent-resume-panel"
  });

  const labelFallback = extractHerdrAcpTerminalMeta({
    argv: ["/bin/zsh"],
    labels: {
      "arp.acp.chat_id": "chat-from-label",
      "arp.acp.provider": "claude",
      "arp.acp.session_id": "sess-9",
      "arp.acp.sock": "/tmp/chat-from-label.sock"
    }
  });
  assert.deepEqual(labelFallback, {
    chatId: "chat-from-label",
    provider: "claude",
    socketPath: "/tmp/chat-from-label.sock",
    acpSessionId: "sess-9"
  });

  assert.equal(extractHerdrAcpTerminalMeta({ argv: ["omp"], labels: {} }), undefined);
});
