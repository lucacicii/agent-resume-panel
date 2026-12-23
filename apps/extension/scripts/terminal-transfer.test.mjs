import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-terminal-transfer-"));
const pendingKey = "agentResume.pendingTerminalTransfer";
const originalLoad = require("module")._load;

class FakeMemento {
  constructor() {
    this.map = new Map();
  }
  get(key) {
    return this.map.get(key);
  }
  async update(key, value) {
    if (value === undefined) this.map.delete(key);
    else this.map.set(key, value);
  }
}

function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error("Timed out waiting for condition"));
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

const calls = {
  panelOpenLocal: [],
  editorOpenLocal: [],
  panelOpenHerdr: [],
  editorOpenHerdr: [],
  panelClose: [],
  editorClose: [],
  panelShow: 0,
  editorShow: 0,
  fallback: [],
  terminals: [],
  events: [],
};

const snapshots = { panel: [], editor: [] };
const fakeTracker = { kind: "tracker" };
let trackerAvailable = true;
let currentWorkspace = undefined;

function makeProvider(name) {
  const prefix = name === "panel" ? "panel" : "editor";
  return {
    snapshotTransferredTabs: () => snapshots[name],
    closeTransferredTabs: (tabs) => {
      calls[`${prefix}Close`].push(tabs);
      calls.events.push(`${prefix}Close`);
    },
    showTransferredTabsSurface: () => {
      calls[`${prefix}Show`] += 1;
    },
    openLocal: (options, behavior) => {
      calls[`${prefix}OpenLocal`].push({ options, behavior });
      calls.events.push(`${prefix}OpenLocal`);
    },
    openHerdr: (...args) => {
      calls[`${prefix}OpenHerdr`].push(args);
      calls.events.push(`${prefix}OpenHerdr`);
    },
  };
}

const vscodeStub = {
  env: { sessionId: "win-old" },
  Disposable: class {
    constructor(fn) {
      this.fn = fn;
    }
    dispose() {
      this.fn?.();
    }
  },
  window: {
    createTerminal: (options) => {
      const terminal = {
        options,
        shown: false,
        sent: [],
        show() {
          this.shown = true;
        },
        sendText(text, addNewline) {
          this.sent.push([text, addNewline]);
        },
      };
      calls.terminals.push(terminal);
      return terminal;
    },
  },
  TerminalLocation: { Panel: 1, Editor: 2 },
  ViewColumn: { Beside: -2 },
};

require("module")._load = function (request, parent, isMain) {
  if (request === "vscode") return vscodeStub;
  if (parent?.filename.endsWith(`${path.sep}out${path.sep}terminal${path.sep}terminalTransfer.js`)) {
    if (request === "./terminalPanelView") {
      return {
        terminalPanelViewProvider: makeProvider("panel"),
        editorWebviewTerminalHost: makeProvider("editor"),
      };
    }
    if (request === "./herdrTerminal") {
      return {
        getHerdrSessionTracker: () => (trackerAvailable ? fakeTracker : undefined),
        openBuiltInHerdrTerminalFallback: (tracker, address, title, location) => {
          calls.fallback.push({ tracker, address, title, location });
        },
      };
    }
    if (request === "./terminalInput") {
      return {
        insertTerminalText: async (terminal, text) => {
          terminal.sent.push([text, false]);
        },
      };
    }
    if (request === "./pendingResume") {
      return { isCurrentWorkspace: (projectPath) => projectPath === currentWorkspace };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

let transfer;
try {
  transfer = require("../out/terminal/terminalTransfer.js");
} finally {
  require("module")._load = originalLoad;
}

const originalPidDescriptor = Object.getOwnPropertyDescriptor(process, "pid");
function setProcessPid(pid) {
  Object.defineProperty(process, "pid", { value: pid, configurable: true, enumerable: true });
}
function restoreProcessPid() {
  Object.defineProperty(process, "pid", originalPidDescriptor);
}

function resetCalls() {
  for (const value of Object.values(calls)) {
    if (Array.isArray(value)) value.length = 0;
    else if (typeof value === "number") continue;
  }
  calls.panelShow = 0;
  calls.editorShow = 0;
}

function makeContext(sessionId = "win-old") {
  vscodeStub.env.sessionId = sessionId;
  return {
    globalState: new FakeMemento(),
    globalStorageUri: { fsPath: tmpDir },
    subscriptions: [],
  };
}

const selectedGroupKey = "id:alpha";
const otherGroupKey = "id:beta";
const activeLocal = {
  kind: "local",
  key: "resume:chat:1",
  title: "Resume",
  cwd: "/repo/panel",
  command: "claude --resume abc",
  initialText: "hello",
  provider: "claude",
  projectPath: "/repo/panel",
  projectKey: selectedGroupKey,
  active: true,
};
const inactiveHerdr = {
  kind: "herdr",
  address: "herdr-123",
  title: "Herdr tab",
  projectKey: selectedGroupKey,
  active: false,
};
const editorLocal = {
  kind: "local",
  key: "shell:1",
  title: "Terminal",
  cwd: "/repo/panel",
  projectKey: selectedGroupKey,
  active: true,
};
const otherLocal = {
  kind: "local",
  key: "shell:2",
  title: "Other terminal",
  cwd: "/repo/other",
  projectPath: "/repo/panel",
  projectKey: otherGroupKey,
  active: false,
};
const otherEditorLocal = {
  kind: "local",
  key: "shell:3",
  title: "Other editor terminal",
  cwd: "/repo/other",
  projectPath: "/repo/panel",
  projectKey: otherGroupKey,
  active: false,
};

async function run() {
  let context = makeContext();
  snapshots.panel = [];
  snapshots.editor = [];
  assert.equal(await transfer.storePendingTerminalTransfer(context, "/repo/panel", selectedGroupKey), undefined);
  assert.equal(await transfer.storePendingTerminalTransfer(context, "/repo/panel", "  "), undefined);
  assert.equal(await transfer.storePendingTerminalTransfer(context, "/repo/panel"), undefined);
  assert.equal(context.globalState.get(pendingKey), undefined);

  snapshots.panel = [activeLocal, inactiveHerdr, otherLocal];
  snapshots.editor = [editorLocal, otherEditorLocal];
  assert.equal(await transfer.storePendingTerminalTransfer(context, "/repo/panel", "id:missing"), undefined);
  assert.equal(context.globalState.get(pendingKey), undefined);
  const stored = await transfer.storePendingTerminalTransfer(context, "/repo/panel", selectedGroupKey);
  assert.ok(stored.id);
  assert.equal(stored.workspacePath, "/repo/panel");
  assert.equal(stored.projectKey, selectedGroupKey);
  assert.equal(stored.sourceWindowId, `win-old:${process.pid}`);
  assert.deepEqual(stored.panel, [activeLocal, inactiveHerdr]);
  assert.deepEqual(stored.editorBeside, [editorLocal]);
  assert.equal(context.globalState.get(pendingKey).id, stored.id);
  assert.equal(
    transfer.hasPendingTerminalTransferForWindow(context),
    false,
    "the source window must not treat its own pending transfer as incoming"
  );
  vscodeStub.env.sessionId = "win-new";
  currentWorkspace = "/repo/panel";
  assert.equal(transfer.hasPendingTerminalTransferForWindow(context), true);
  currentWorkspace = "/repo/other";
  assert.equal(transfer.hasPendingTerminalTransferForWindow(context), false);
  currentWorkspace = "/repo/panel";
  await context.globalState.update(pendingKey, { ...stored, createdAt: Date.now() - 120000 });
  assert.equal(transfer.hasPendingTerminalTransferForWindow(context), false);
  await context.globalState.update(pendingKey, { ...stored, projectKey: "" });
  assert.equal(transfer.hasPendingTerminalTransferForWindow(context), false);
  await context.globalState.update(pendingKey, stored);
  currentWorkspace = undefined;
  vscodeStub.env.sessionId = "win-old";

  await transfer.discardPendingTerminalTransfer(context, "wrong-id");
  assert.equal(context.globalState.get(pendingKey).id, stored.id);
  await transfer.discardPendingTerminalTransfer(context, stored.id);
  assert.equal(context.globalState.get(pendingKey), undefined);

  snapshots.panel = [activeLocal, inactiveHerdr, otherLocal];
  snapshots.editor = [editorLocal, otherEditorLocal];
  context = makeContext();
  await transfer.storePendingTerminalTransfer(context, "/repo/panel", selectedGroupKey);
  resetCalls();
  await transfer.consumePendingTerminalTransfer(context);
  assert.ok(context.globalState.get(pendingKey), "source session must not consume its own pending transfer");
  assert.equal(calls.panelOpenLocal.length + calls.panelOpenHerdr.length + calls.editorOpenLocal.length, 0);

  vscodeStub.env.sessionId = "win-new";
  currentWorkspace = "/repo/other";
  resetCalls();
  await transfer.consumePendingTerminalTransfer(context);
  assert.ok(context.globalState.get(pendingKey), "other workspace must not consume pending transfer");
  assert.equal(calls.panelOpenLocal.length + calls.panelOpenHerdr.length + calls.editorOpenLocal.length, 0);

  currentWorkspace = "/repo/panel";
  const stale = context.globalState.get(pendingKey);
  stale.createdAt = Date.now() - 120000;
  await context.globalState.update(pendingKey, stale);
  resetCalls();
  await transfer.consumePendingTerminalTransfer(context);
  assert.equal(context.globalState.get(pendingKey), undefined);
  assert.equal(calls.panelOpenLocal.length + calls.panelOpenHerdr.length + calls.editorOpenLocal.length, 0);

  currentWorkspace = "/repo/panel";
  snapshots.panel = [activeLocal];
  snapshots.editor = [editorLocal];
  const legacyContext = makeContext("win-new");
  const legacyPending = await transfer.storePendingTerminalTransfer(
    legacyContext,
    "/repo/panel",
    selectedGroupKey
  );
  delete legacyPending.sourceWindowId;
  await legacyContext.globalState.update(pendingKey, legacyPending);
  resetCalls();
  await transfer.consumePendingTerminalTransfer(legacyContext);
  assert.equal(legacyContext.globalState.get(pendingKey), undefined);
  assert.equal(calls.panelOpenLocal.length + calls.panelOpenHerdr.length + calls.editorOpenLocal.length, 0);

  snapshots.editor = [];
  const noGroupState = new FakeMemento();
  const noGroupOld = makeContext("win-old");
  noGroupOld.globalState = noGroupState;
  const noGroupNew = makeContext("win-new");
  noGroupNew.globalState = noGroupState;
  vscodeStub.env.sessionId = "win-old";
  const noGroupPending = await transfer.storePendingTerminalTransfer(
    noGroupOld,
    "/repo/panel",
    selectedGroupKey
  );
  delete noGroupPending.projectKey;
  await noGroupOld.globalState.update(pendingKey, noGroupPending);
  vscodeStub.env.sessionId = "win-new";
  resetCalls();
  await transfer.consumePendingTerminalTransfer(noGroupNew);
  assert.equal(noGroupState.get(pendingKey), undefined, "legacy pending without project group must be cleared");
  assert.equal(calls.panelOpenLocal.length + calls.panelOpenHerdr.length + calls.editorOpenLocal.length, 0);

  snapshots.panel = [activeLocal, inactiveHerdr, otherLocal];
  snapshots.editor = [editorLocal, otherEditorLocal];
  const successState = new FakeMemento();
  const oldContext = makeContext("someValue.sessionId");
  oldContext.globalState = successState;
  const newContext = makeContext("someValue.sessionId");
  newContext.globalState = successState;
  const oldPid = originalPidDescriptor.value;
  setProcessPid(oldPid);
  let restoredPending;
  try {
    restoredPending = await transfer.storePendingTerminalTransfer(
      oldContext,
      "/repo/panel",
      selectedGroupKey
    );
    assert.equal(restoredPending.projectKey, selectedGroupKey);
    assert.equal(restoredPending.sourceWindowId, `someValue.sessionId:${oldPid}`);
    setProcessPid(oldPid + 1);
    resetCalls();
    transfer.watchTerminalTransferAck(oldContext, restoredPending);
    await transfer.consumePendingTerminalTransfer(newContext);
  } finally {
    restoreProcessPid();
  }
  assert.equal(successState.get(pendingKey), undefined);
  assert.deepEqual(calls.panelClose, [[activeLocal, inactiveHerdr]]);
  assert.deepEqual(calls.editorClose, [[editorLocal]]);
  assert.ok(calls.events.indexOf("panelClose") < calls.events.indexOf("panelOpenLocal"));
  assert.ok(calls.events.indexOf("panelClose") < calls.events.indexOf("panelOpenHerdr"));
  assert.ok(calls.events.indexOf("editorClose") < calls.events.indexOf("editorOpenLocal"));
  assert.deepEqual(calls.panelOpenLocal, [
    {
      options: {
        key: activeLocal.key,
        title: activeLocal.title,
        cwd: activeLocal.cwd,
        command: activeLocal.command,
        initialText: activeLocal.initialText,
        provider: activeLocal.provider,
        projectPath: activeLocal.projectPath,
        onFallbackToNative: calls.panelOpenLocal[0].options.onFallbackToNative,
      },
      behavior: { activate: true, revealSurface: false, preserveFocus: true },
    },
  ]);
  assert.deepEqual(calls.panelOpenHerdr[0].slice(0, 3), [fakeTracker, "herdr-123", "Herdr tab"]);
  assert.equal(calls.panelOpenHerdr[0][4], false);
  assert.equal(calls.panelOpenHerdr[0][5], false);
  assert.equal(calls.panelOpenHerdr[0][6], true);
  calls.panelOpenHerdr[0][3]();
  assert.deepEqual(calls.fallback.at(-1), {
    tracker: fakeTracker,
    address: "herdr-123",
    title: "Herdr tab",
    location: "panel",
  });
  assert.deepEqual(calls.editorOpenLocal[0], {
    options: {
      key: editorLocal.key,
      title: editorLocal.title,
      cwd: editorLocal.cwd,
      command: undefined,
      initialText: undefined,
      provider: undefined,
      projectPath: undefined,
      onFallbackToNative: calls.editorOpenLocal[0].options.onFallbackToNative,
    },
    behavior: { activate: true, revealSurface: false, preserveFocus: true },
  });
  assert.equal(calls.editorShow, 1);
  assert.equal(calls.panelShow, 1);
  const ackPath = path.join(tmpDir, "terminal-transfer-ack");
  assert.equal(fs.existsSync(ackPath), false);
  for (const disposable of oldContext.subscriptions) disposable.dispose();

  calls.editorOpenLocal[0].options.onFallbackToNative();
  assert.equal(calls.terminals.length, 1);
  assert.equal(calls.terminals[0].options.location.viewColumn, -2);
  assert.equal(calls.terminals[0].options.location.preserveFocus, true);
  assert.equal(calls.terminals[0].shown, true);
  assert.deepEqual(calls.terminals[0].sent, []);

  calls.panelOpenLocal[0].options.onFallbackToNative();
  assert.equal(calls.terminals.length, 2);
  assert.equal(calls.terminals[1].options.location, 1);
  assert.deepEqual(calls.terminals[1].sent, [["claude --resume abc", true]]);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.deepEqual(calls.terminals[1].sent.at(-1), ["hello", false]);

  trackerAvailable = false;
  currentWorkspace = "/repo/panel";
  snapshots.panel = [inactiveHerdr];
  snapshots.editor = [];
  const unavailableOld = makeContext("win-old");
  const unavailableNew = makeContext("win-new");
  unavailableOld.globalState = unavailableNew.globalState = new FakeMemento();
  vscodeStub.env.sessionId = "win-old";
  await transfer.storePendingTerminalTransfer(unavailableOld, "/repo/panel", selectedGroupKey);
  vscodeStub.env.sessionId = "win-new";
  resetCalls();
  await transfer.consumePendingTerminalTransfer(unavailableNew);
  assert.ok(unavailableNew.globalState.get(pendingKey), "pending transfer must stay when tracker is unavailable");
  assert.equal(calls.panelClose.length, 0);
  assert.equal(calls.panelOpenHerdr.length, 0);
  assert.equal(calls.panelShow, 0);
  assert.equal(fs.existsSync(ackPath), false);
  trackerAvailable = true;

  context = makeContext("win-old");
  snapshots.panel = [activeLocal];
  snapshots.editor = [editorLocal];
  const watchPending = await transfer.storePendingTerminalTransfer(
    context,
    "/repo/panel",
    selectedGroupKey
  );
  resetCalls();
  transfer.watchTerminalTransferAck(context, watchPending);
  assert.equal(context.subscriptions.length, 1);
  await fs.promises.writeFile(ackPath, `closed:${watchPending.id}`, "utf8");
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(calls.panelClose.length, 0);
  await fs.promises.writeFile(ackPath, `claimed:${watchPending.id}`, "utf8");
  await waitFor(() => fs.readFileSync(ackPath, "utf8") === `closed:${watchPending.id}`);
  assert.deepEqual(calls.panelClose[0], watchPending.panel);
  assert.deepEqual(calls.editorClose[0], watchPending.editorBeside);
  await fs.promises.rm(ackPath, { force: true });
  for (const disposable of context.subscriptions) disposable.dispose();

  console.log("terminal-transfer.test.mjs: all assertions passed");
}

try {
  await run();
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
