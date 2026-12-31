#!/usr/bin/env node

import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  DISPATCH_WAIT_IDLE_GRACE_MS,
  collectDispatchTasks,
  formatFollowUpTerminalLine,
  formatStoppedTaskMessage,
  inferDispatchStatusFromJsonlTail,
  isDispatchWaitSettled,
  isTerminalSettledAfterKill,
  mapDispatchStatus,
  needsFileHandoffForFollowUp,
  resolvePersistedStopOverride,
  terminalToDispatchTask
} = require("../out/dispatch/dispatchTasks.js");
const {
  DISPATCH_LABEL_CHAT,
  DISPATCH_LABEL_OUTPUT,
  DISPATCH_LABEL_PROJECT,
  DISPATCH_LABEL_PROVIDER,
  DISPATCH_LABEL_TASK
} = require("@agent-resume/core/extension");

function makeTerminal(overrides = {}) {
  return {
    address: "t1",
    name: "worker-1",
    cwd: "/repo",
    state: "live",
    created_ms: 1000,
    labels: {
      [DISPATCH_LABEL_CHAT]: "chat-1",
      [DISPATCH_LABEL_TASK]: "task-1",
      [DISPATCH_LABEL_PROVIDER]: "omp",
      [DISPATCH_LABEL_PROJECT]: "/repo"
    },
    ...overrides
  };
}

assert.equal(mapDispatchStatus({ state: "live", status: { state: "Working" } }), "working");
assert.equal(mapDispatchStatus({ state: "finished", status: { state: "error" } }), "error");
assert.equal(mapDispatchStatus({ state: "finished", status: { state: "working" } }), "done");
assert.equal(mapDispatchStatus({ state: "finished" }), "done");
assert.equal(mapDispatchStatus({ state: "live" }), "working");
assert.equal(mapDispatchStatus({ state: "other" }), "unknown");

assert.equal(terminalToDispatchTask(makeTerminal({ labels: {} })), undefined);

const task = terminalToDispatchTask(
  makeTerminal({
    labels: {
      [DISPATCH_LABEL_CHAT]: "chat-1",
      [DISPATCH_LABEL_TASK]: "task-1",
      [DISPATCH_LABEL_PROVIDER]: "omp",
      [DISPATCH_LABEL_PROJECT]: "/repo",
      [DISPATCH_LABEL_OUTPUT]: "/tmp/plan.md"
    },
    status: { state: "blocked", msg: "needs approval", progress: 0.5, title: "Fixing tests" },
    finished_ms: 2000,
    exit_code: 0
  })
);
assert.equal(task.taskId, "task-1");
assert.equal(task.projectPath, "/repo");
assert.equal(task.provider, "omp");
assert.equal(task.status, "blocked");
assert.equal(task.message, "needs approval");
assert.equal(task.progress, 0.5);
assert.equal(task.title, "Fixing tests");
assert.equal(task.finishedAt, 2000);
assert.equal(task.exitCode, 0);
assert.equal(task.outputFile, "/tmp/plan.md");

const fallback = terminalToDispatchTask(
  makeTerminal({ labels: { [DISPATCH_LABEL_CHAT]: "chat-1", [DISPATCH_LABEL_TASK]: "task-2" }, cwd: "/cwd-repo" })
);
assert.equal(fallback.projectPath, "/cwd-repo");

const terminals = [
  makeTerminal({ address: "t3", created_ms: 3000, labels: { [DISPATCH_LABEL_CHAT]: "chat-1", [DISPATCH_LABEL_TASK]: "task-3" } }),
  makeTerminal({ address: "t1", created_ms: 1000 }),
  makeTerminal({ address: "t2", created_ms: 2000, labels: { [DISPATCH_LABEL_CHAT]: "chat-2", [DISPATCH_LABEL_TASK]: "task-2" } }),
  makeTerminal({ address: "t4", labels: { [DISPATCH_LABEL_CHAT]: "chat-1" } })
];
const collected = collectDispatchTasks(terminals, "chat-1");
assert.deepEqual(collected.map((item) => item.address), ["t1", "t3"]);

assert.equal(needsFileHandoffForFollowUp("run pnpm test"), false);
assert.equal(needsFileHandoffForFollowUp("line 1\nline 2"), true);
assert.equal(needsFileHandoffForFollowUp("x".repeat(450)), true);

assert.equal(formatFollowUpTerminalLine("  fix   lint \n now "), "fix lint now");
assert.equal(
  formatFollowUpTerminalLine("Address review findings", "/tmp/review.md"),
  "Address review findings (Read full details in /tmp/review.md)"
);
assert.equal(
  formatFollowUpTerminalLine("Please read /tmp/review.md", "/tmp/review.md"),
  "Please read /tmp/review.md"
);

// Stale idle immediately after send_task must wait through the grace window.
assert.equal(
  isDispatchWaitSettled({ state: "live", status: { state: "idle" }, status_ms: 900 }, 1000, 1500),
  false
);
// Once status_ms advances past lastSentAt or grace window elapses, idle settles.
assert.equal(
  isDispatchWaitSettled({ state: "live", status: { state: "idle" }, status_ms: 1200 }, 1000, 1500),
  true
);
assert.equal(
  isDispatchWaitSettled(
    { state: "live", status: { state: "idle" }, status_ms: 900 },
    1000,
    1000 + DISPATCH_WAIT_IDLE_GRACE_MS + 1
  ),
  true
);
// Working never settles; blocked / done / error / finished settle immediately.
assert.equal(isDispatchWaitSettled({ state: "live", status: { state: "working" } }, 1000, 50_000), false);
assert.equal(isDispatchWaitSettled({ state: "live", status: { state: "blocked" }, status_ms: 900 }, 1000, 1050), true);
assert.equal(isDispatchWaitSettled({ state: "finished", status: { state: "working" } }, 1000, 1050), true);

// JSONL tail status inference for CLI agents without Herdr OSC 7501 status (e.g. omp):
const ompCompletedTail = [
  "partial-truncated-first-line",
  JSON.stringify({ type: "message", timestamp: "2026-12-30T07:36:51.764Z", message: { role: "assistant", stopReason: "toolUse" } }),
  JSON.stringify({ type: "custom", timestamp: "2026-12-30T07:36:51.767Z", customType: "tool_execution_start" }),
  JSON.stringify({ type: "message", timestamp: "2026-12-30T07:36:52.981Z", message: { role: "toolResult" } }),
  JSON.stringify({ type: "message", timestamp: "2026-12-30T07:36:58.417Z", message: { role: "assistant", stopReason: "stop" } }),
  JSON.stringify({ type: "custom_message", timestamp: "2026-12-30T07:36:58.419Z", customType: "advisor" }),
  JSON.stringify({ type: "model_usage", timestamp: "2026-12-30T07:37:00.738Z" })
].join("\n");
assert.equal(inferDispatchStatusFromJsonlTail(ompCompletedTail), "done");

// Stale completion prior to a newer send_task follow-up must NOT prematurely settle:
const afterFollowUpMs = Date.parse("2026-12-30T07:37:10.000Z");
assert.equal(
  inferDispatchStatusFromJsonlTail(ompCompletedTail, { lastSentAtMs: afterFollowUpMs }),
  undefined
);

// Still executing tool calls => working:
const ompWorkingTail = [
  JSON.stringify({ type: "message", timestamp: "2026-12-30T07:36:51.764Z", message: { role: "assistant", stopReason: "toolUse" } }),
  JSON.stringify({ type: "custom", timestamp: "2026-12-30T07:36:51.767Z", customType: "tool_execution_start" })
].join("\n");
assert.equal(inferDispatchStatusFromJsonlTail(ompWorkingTail), "working");

// Error / aborted stopReason => error:
const ompErrorTail = JSON.stringify({
  type: "message",
  timestamp: "2026-12-30T07:37:20.000Z",
  message: { role: "assistant", stopReason: "aborted" }
});
assert.equal(inferDispatchStatusFromJsonlTail(ompErrorTail), "error");

// Claude and Codex JSONL formats:
const claudeDoneTail = [
  JSON.stringify({ type: "user", timestamp: "2026-12-30T07:38:00.000Z" }),
  JSON.stringify({ type: "assistant", timestamp: "2026-12-30T07:38:10.000Z", message: { stop_reason: "end_turn" } })
].join("\n");
assert.equal(inferDispatchStatusFromJsonlTail(claudeDoneTail), "done");

const codexDoneTail = [
  JSON.stringify({ type: "event_msg", timestamp: "2026-12-30T07:38:00.000Z", payload: { type: "user_message" } }),
  JSON.stringify({ type: "event_msg", timestamp: "2026-12-30T07:38:15.000Z", payload: { type: "task_complete" } })
].join("\n");
assert.equal(inferDispatchStatusFromJsonlTail(codexDoneTail), "done");

// Exit verification and persisted stop override after manual/coordinator stop:
assert.equal(isTerminalSettledAfterKill(undefined), true);
assert.equal(isTerminalSettledAfterKill({ state: "finished" }), true);
assert.equal(isTerminalSettledAfterKill({ state: "closed" }), true);
assert.equal(isTerminalSettledAfterKill({ state: "live" }), false);

assert.deepEqual(
  resolvePersistedStopOverride({ status: "stopped", stopReason: "user" }, { state: "finished" }),
  { status: "stopped", stopReason: "user" }
);
assert.deepEqual(
  resolvePersistedStopOverride({ status: "stopped", stopReason: "coordinator" }, undefined),
  { status: "stopped", stopReason: "coordinator" }
);
assert.deepEqual(
  resolvePersistedStopOverride({ status: "stopped" }, { state: "closed" }),
  { status: "stopped" }
);
assert.equal(
  resolvePersistedStopOverride({ status: "stopped", stopReason: "user" }, { state: "live" }),
  undefined
);
assert.equal(
  resolvePersistedStopOverride({ status: "done" }, { state: "finished" }),
  undefined
);

assert.equal(formatStoppedTaskMessage("user"), "Stopped by user.");
assert.equal(formatStoppedTaskMessage("coordinator"), "Stopped by coordinator.");
assert.equal(formatStoppedTaskMessage(undefined), "Stopped by coordinator.");

console.log("dispatch-tasks.test.mjs: all assertions passed");
