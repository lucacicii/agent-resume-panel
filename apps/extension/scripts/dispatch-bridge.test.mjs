#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import Module, { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

let activeTracker;
let onCatalogTitleQuery;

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
    parent?.filename?.endsWith(path.join("out", "dispatch", "dispatchBridge.js"))
  ) {
    return {
      getHerdrSessionTracker: () => activeTracker,
      launchCommandInHerdr: async () => {
        throw new Error("unexpected launchCommandInHerdr call");
      }
    };
  }
  if (
    request === "../catalog" &&
    parent?.filename?.endsWith(path.join("out", "dispatch", "dispatchBridge.js"))
  ) {
    return {
      loadCatalogSettings: () => ({ dbPath: "" }),
      querySessionsByExactTitle: async () => {
        if (onCatalogTitleQuery) {
          await onCatalogTitleQuery();
        }
        return [];
      },
      querySessionTranscriptRefs: async () => undefined
    };
  }
  return origLoad.call(this, request, parent, isMain);
};

const require = createRequire(import.meta.url);
const {
  DISPATCH_LABEL_CHAT,
  DISPATCH_LABEL_OUTPUT,
  DISPATCH_LABEL_PROJECT,
  DISPATCH_LABEL_PROVIDER,
  DISPATCH_LABEL_TASK
} = require("@agent-resume/core/extension");
const {
  listDispatchTasks,
  readDispatchTask,
  stopDispatchTask,
  waitDispatchTask
} = require("../out/dispatch/dispatchBridge.js");

function makeTerminal(chatId, taskId, overrides = {}) {
  return {
    address: `term-${taskId}`,
    name: `worker-${taskId}`,
    cwd: "/repo",
    state: "live",
    created_ms: 1000,
    ...overrides,
    labels: {
      [DISPATCH_LABEL_CHAT]: chatId,
      [DISPATCH_LABEL_TASK]: taskId,
      [DISPATCH_LABEL_PROVIDER]: "omp",
      [DISPATCH_LABEL_PROJECT]: "/repo",
      ...(overrides.labels ?? {})
    }
  };
}

function createFakeTracker(initialTerminals, options = {}) {
  let terminals = [...initialTerminals];
  let daemonAvailable = options.daemonAvailable ?? true;
  const listeners = new Set();
  const killCalls = [];

  const emit = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };

  return {
    killCalls,
    getTerminals: () => terminals,
    setTerminals: (next, shouldEmit = true) => {
      terminals = [...next];
      if (shouldEmit) {
        emit();
      }
    },
    setDaemonAvailable: (next) => {
      daemonAvailable = next;
    },
    isDaemonAvailable: () => daemonAvailable,
    runningSessionOf: () => undefined,
    onDidChange: (listener) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    refresh: async () => {
      if (options.onRefresh) {
        await options.onRefresh({
          getTerminals: () => terminals,
          setTerminals: (next) => {
            terminals = [...next];
          },
          setDaemonAvailable: (next) => {
            daemonAvailable = next;
          },
          emit
        });
      }
      emit();
    },
    client: {
      call: async (method, params) => {
        if (method === "terminal.kill") {
          killCalls.push(params.terminal);
          if (options.onKill) {
            await options.onKill(params.terminal, {
              getTerminals: () => terminals,
              setTerminals: (next) => {
                terminals = [...next];
              },
              setDaemonAvailable: (next) => {
                daemonAvailable = next;
              },
              emit
            });
          }
        }
        return {};
      },
      readTerminal: async () => ({ text: "screen tail output" })
    }
  };
}

function withTempPanelHome(fn) {
  const panelHome = fs.mkdtempSync(path.join(os.tmpdir(), "arp-dispatch-stop-"));
  return Promise.resolve()
    .then(() => fn(panelHome))
    .finally(() => {
      activeTracker = undefined;
      onCatalogTitleQuery = undefined;
      fs.rmSync(panelHome, { recursive: true, force: true });
    });
}

test("stopDispatchTask refuses to persist stopped when terminal stays live after kill", async () => {
  await withTempPanelHome(async (panelHome) => {
    const chatId = "chat-live";
    const taskId = "task-live";
    activeTracker = createFakeTracker([makeTerminal(chatId, taskId)]);

    await assert.rejects(
      () => stopDispatchTask(chatId, taskId, panelHome, "user"),
      /Could not confirm worker terminal .* stopped \(still live\)/
    );
    assert.deepEqual(activeTracker.killCalls, [`term-${taskId}`]);

    const tasks = await listDispatchTasks(chatId, panelHome);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].status, "working");
    assert.equal(tasks[0].stopReason, undefined);
  });
});

test("stopDispatchTask(user) persists stopped after terminal disappears and keeps read/wait truthful", async () => {
  await withTempPanelHome(async (panelHome) => {
    const chatId = "chat-user-gone";
    const taskId = "task-user-gone";
    const outputFile = path.join(panelHome, "dispatch", `${taskId}-result.md`);
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    fs.writeFileSync(outputFile, "partial output before stop\n", "utf8");

    activeTracker = createFakeTracker(
      [makeTerminal(chatId, taskId, { labels: { [DISPATCH_LABEL_OUTPUT]: outputFile } })],
      {
        onKill: (_addr, state) => {
          state.setTerminals([]);
        }
      }
    );

    const stopped = await stopDispatchTask(chatId, taskId, panelHome, "user");
    assert.deepEqual(stopped, {
      ok: true,
      taskId,
      address: `term-${taskId}`,
      status: "stopped",
      stopReason: "user"
    });

    const tasks = await listDispatchTasks(chatId, panelHome);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].status, "stopped");
    assert.equal(tasks[0].stopReason, "user");
    assert.equal(tasks[0].terminalState, "closed");
    assert.equal(typeof tasks[0].finishedAt, "number");

    const read = await readDispatchTask(chatId, taskId, 40, panelHome);
    assert.equal(read.status, "stopped");
    assert.equal(read.stopReason, "user");
    assert.equal(read.message, "Stopped by user.");
    assert.equal(read.result?.text, "partial output before stop");

    const waited = await waitDispatchTask(chatId, taskId, { panelHome }, 5);
    assert.equal(waited.status, "stopped");
    assert.equal(waited.stopReason, "user");
    assert.equal(waited.message, "Stopped by user.");
    assert.equal(waited.timedOut, false);
  });
});

test("stopDispatchTask(coordinator) overrides stale Herdr finished status across list/read/wait", async () => {
  await withTempPanelHome(async (panelHome) => {
    const chatId = "chat-coord-stale";
    const taskId = "task-coord-stale";
    activeTracker = createFakeTracker(
      [makeTerminal(chatId, taskId, { status: { state: "blocked", msg: "needs approval" } })],
      {
        onKill: (_addr, state) => {
          state.setTerminals([
            makeTerminal(chatId, taskId, {
              state: "finished",
              finished_ms: 5555,
              exit_code: 143,
              status: { state: "blocked", msg: "needs approval" }
            })
          ]);
        }
      }
    );

    await stopDispatchTask(chatId, taskId, panelHome, "coordinator");

    const tasks = await listDispatchTasks(chatId, panelHome);
    assert.equal(tasks[0].status, "stopped");
    assert.equal(tasks[0].stopReason, "coordinator");
    assert.equal(tasks[0].rawState, "blocked");
    assert.equal(tasks[0].message, undefined);
    assert.equal(tasks[0].finishedAt, 5555);

    const read = await readDispatchTask(chatId, taskId, 40, panelHome);
    assert.equal(read.status, "stopped");
    assert.equal(read.stopReason, "coordinator");
    assert.equal(read.message, "Stopped by coordinator.");

    const waited = await waitDispatchTask(chatId, taskId, { panelHome }, 5);
    assert.equal(waited.status, "stopped");
    assert.equal(waited.stopReason, "coordinator");
    assert.equal(waited.message, "Stopped by coordinator.");
    assert.equal(waited.exitCode, 143);
    assert.equal(waited.timedOut, false);
  });
});

test("waitDispatchTask and listDispatchTasks wait for concurrent stopDispatchTask without flashing error or done", async () => {
  await withTempPanelHome(async (panelHome) => {
    const chatId = "chat-race";
    const taskId = "task-race";
    let listPromise;
    let firstKillRefresh = true;

    activeTracker = createFakeTracker(
      [makeTerminal(chatId, taskId, { status: { state: "working" } })],
      {
        onKill: (_addr, state) => {
          state.setTerminals([]);
        },
        onRefresh: async (state) => {
          if (firstKillRefresh && state.getTerminals().length === 0) {
            firstKillRefresh = false;
            listPromise = listDispatchTasks(chatId, panelHome, { refresh: false });
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
      }
    );

    const waitPromise = waitDispatchTask(chatId, taskId, { panelHome }, 5);
    await new Promise((resolve) => setTimeout(resolve, 15));

    const [stopA, stopB, waited] = await Promise.all([
      stopDispatchTask(chatId, taskId, panelHome, "user"),
      stopDispatchTask(chatId, taskId, panelHome, "user"),
      waitPromise
    ]);
    const listed = await listPromise;

    assert.deepEqual(activeTracker.killCalls, [`term-${taskId}`]);
    assert.equal(stopA.status, "stopped");
    assert.equal(stopB.status, "stopped");
    assert.equal(waited.status, "stopped");
    assert.equal(waited.stopReason, "user");
    assert.equal(waited.message, "Stopped by user.");
    assert.equal(waited.timedOut, false);
    assert.equal(listed[0].status, "stopped");
    assert.equal(listed[0].stopReason, "user");
  });
});

test("waitDispatchTask still returns error when an unstopped terminal disappears unexpectedly", async () => {
  await withTempPanelHome(async (panelHome) => {
    const chatId = "chat-unexpected";
    const taskId = "task-unexpected";
    activeTracker = createFakeTracker([makeTerminal(chatId, taskId, { status: { state: "working" } })]);

    const waitPromise = waitDispatchTask(chatId, taskId, { panelHome }, 5);
    await new Promise((resolve) => setTimeout(resolve, 15));
    activeTracker.setTerminals([]);

    const waited = await waitPromise;
    assert.equal(waited.status, "error");
    assert.equal(waited.stopReason, undefined);
    assert.match(waited.message, /disappeared before settling/);
  });
});

test("stopDispatchTask refuses to confirm stopped when refresh fails or daemon is unavailable", async () => {
  await withTempPanelHome(async (panelHome) => {
    const chatId = "chat-refresh-fail";
    const taskId = "task-refresh-fail";
    let shouldFailRefresh = false;

    activeTracker = createFakeTracker([makeTerminal(chatId, taskId)], {
      onKill: (_addr, state) => {
        shouldFailRefresh = true;
        // Even if the cached list looks empty, a failed refresh must not prove exit.
        state.setTerminals([]);
      },
      onRefresh: async () => {
        if (shouldFailRefresh) {
          throw new Error("Herdr RPC failed");
        }
      }
    });

    await assert.rejects(
      () => stopDispatchTask(chatId, taskId, panelHome, "user"),
      /Herdr daemon unavailable or refresh failed/
    );

    const historyDir = path.join(panelHome, "dispatch");
    assert.equal(fs.existsSync(historyDir), false);
  });
});

test("listDispatchTasks reconciles against stopDispatchTask completing during async enrichment", async () => {
  await withTempPanelHome(async (panelHome) => {
    const chatId = "chat-list-race";
    const taskId = "task-list-race";
    activeTracker = createFakeTracker(
      [
        makeTerminal(chatId, taskId, {
          name: "Worker Title Lookup",
          title: "Worker Title Lookup Session",
          argv: ["omp"],
          status: { state: "working", app: "omp", title: "Worker Title Lookup Session" }
        })
      ],
      {
        onKill: (_addr, state) => {
          state.setTerminals([]);
        }
      }
    );

    let stoppedDuringList = false;
    onCatalogTitleQuery = async () => {
      if (!stoppedDuringList) {
        stoppedDuringList = true;
        await stopDispatchTask(chatId, taskId, panelHome, "user");
      }
    };

    const listed = await listDispatchTasks(chatId, panelHome);
    assert.equal(stoppedDuringList, true);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].status, "stopped");
    assert.equal(listed[0].stopReason, "user");
    assert.equal(listed[0].terminalState, "closed");

    // Re-read after list completed to confirm disk history was not overwritten back to working/done.
    const reread = await listDispatchTasks(chatId, panelHome);
    assert.equal(reread[0].status, "stopped");
    assert.equal(reread[0].stopReason, "user");
  });
});

test("waitDispatchTask timeout racing with stopDispatchTask returns stopped with timedOut=false", async () => {
  await withTempPanelHome(async (panelHome) => {
    const chatId = "chat-timeout-stop";
    const taskId = "task-timeout-stop";
    let failTimeoutRefresh = false;

    activeTracker = createFakeTracker([makeTerminal(chatId, taskId, { status: { state: "working" } })], {
      onKill: (_addr, state) => {
        state.setTerminals([]);
      },
      onRefresh: async (state) => {
        if (failTimeoutRefresh) {
          failTimeoutRefresh = false;
          // Trigger stop after timeout refresh rejects so waitDispatchTask hits the non-missing branch.
          void stopDispatchTask(chatId, taskId, panelHome, "user");
          throw new Error("timeout refresh failed");
        }
        return state;
      }
    });

    const waitPromise = waitDispatchTask(chatId, taskId, { panelHome }, 1);
    setTimeout(() => {
      failTimeoutRefresh = true;
    }, 100);

    const waited = await waitPromise;
    assert.equal(waited.status, "stopped");
    assert.equal(waited.stopReason, "user");
    assert.equal(waited.timedOut, false);
    assert.equal(waited.message, "Stopped by user.");
  });
});
