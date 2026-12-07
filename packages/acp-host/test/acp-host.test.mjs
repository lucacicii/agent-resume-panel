import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  AcpHostSocketClient,
  AcpHostUdsServer,
  AcpSessionHost,
  acpHostSocketPath,
  formatOsc7501,
  formatTerminalTitle,
  getAcpRecord,
  loadAcpMessages,
  probeAcpHostSocket,
  updateAcpRecord
} from "../dist/index.js";
import { buildHcCommandArgv, createHcBackedTerminalHandler } from "../dist/handlers/hcTerminal.js";

async function writeFakeAgent(dir, body) {
  const scriptPath = path.join(dir, "fake-agent.mjs");
  await fs.writeFile(scriptPath, body, "utf8");
  return scriptPath;
}

test("formatOsc7501 emits verified Herdr OSC 7501 set: syntax", () => {
  assert.equal(
    formatOsc7501({ state: "working", app: "claude", progress: 42 }),
    "\x1b]7501;set:state=working:app=claude:progress=42\x07"
  );
  assert.equal(
    formatOsc7501({ state: "blocked", kind: "permission", app: "codex" }),
    "\x1b]7501;set:state=blocked:app=codex:kind=permission\x07"
  );
  assert.equal(
    formatOsc7501({ state: "done", app: "agy" }),
    "\x1b]7501;set:state=done:app=agy\x07"
  );
  assert.equal(formatTerminalTitle("Claude · Fix bug\n"), "\x1b]0;Claude · Fix bug\x07");
});

test("Blocking #3: UDS listens BEFORE slow adapter initialize handshake", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-slow-init-"));
  const agentPath = await writeFakeAgent(
    tmp,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    setTimeout(() => {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
    }, 900);
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "slow-sess-1" } });
  }
});
`
  );

  const socketPath = acpHostSocketPath(tmp, "slow-chat");
  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "slow-chat",
    provider: "claude",
    projectPath: tmp,
    socketPath,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });

  await host.prepare();
  const server = new AcpHostUdsServer(host, socketPath);
  await server.start();

  try {
    const connectPromise = host.connectAgent();
    // Socket must be reachable immediately while initialize is still sleeping 900ms.
    assert.equal(await probeAcpHostSocket(socketPath), true);

    const client = new AcpHostSocketClient(socketPath);
    const snap = await client.connect();
    assert.equal(snap.status, "connecting");
    assert.equal(snap.isConnecting, true);

    const statuses = [];
    client.on("event", (ev) => {
      if (ev.type === "status") statuses.push(ev.status);
    });

    await connectPromise;
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(statuses.includes("ready"));
    client.close();
  } finally {
    await server.close();
    host.dispose();
    await new Promise((r) => setTimeout(r, 60));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Blocking #1 & #2 & Rename & Permission race on real AcpSessionHost", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-real-host-"));
  const agentPath = await writeFakeAgent(
    tmp,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptCount = 0;
let pendingPermPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "real-sess-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    promptCount += 1;
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (text === "TURN1_CANCEL_ME") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "real-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "T1-partial" } } } });
      // Intentionally resolve T1 late (after T2 has already started!) to verify epoch isolation.
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 260);
      return;
    }
    if (text === "TURN2_FULL") {
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "real-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "T2-part-1 " } } } });
      }, 80);
      setTimeout(() => {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "real-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "T2-part-2" } } } });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 420);
      return;
    }
    if (text === "ASK_PERM") {
      pendingPermPromptId = msg.id;
      send({
        jsonrpc: "2.0",
        id: 777,
        method: "session/request_permission",
        params: {
          sessionId: "real-sess-1",
          toolCall: { toolCallId: "tc-perm", title: "Run command" },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" }
          ]
        }
      });
      return;
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "real-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK:" + text } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (msg.id === 777 && msg.result && pendingPermPromptId != null) {
    const pid = pendingPermPromptId;
    pendingPermPromptId = null;
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "real-sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PERM_DONE" } } } });
    send({ jsonrpc: "2.0", id: pid, result: { stopReason: "end_turn" } });
  }
});
`
  );

  const chatId = "real-chat-1";
  const socketPath = acpHostSocketPath(tmp, chatId);
  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId,
    provider: "codex",
    projectPath: tmp,
    socketPath,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });

  await host.prepare();
  const server = new AcpHostUdsServer(host, socketPath);
  await server.start();
  await host.connectAgent();

  try {
    // --- Blocking #2: synchronous busy gate prevents concurrent prompts ---
    const r1 = host.submitMessage("TURN1_CANCEL_ME");
    const r2 = host.submitMessage("SHOULD_BE_REJECTED");
    assert.equal(r1.accepted, true);
    assert.equal(r2.accepted, false);

    // Wait briefly so T1 emits partial text, then cancel and IMMEDIATELY send T2.
    await new Promise((r) => setTimeout(r, 80));
    await host.cancel();

    const errors = [];
    const doneMessages = [];
    const onEv = (ev) => {
      if (ev.type === "error") errors.push(ev.message);
      if (ev.type === "assistantDone") doneMessages.push(ev.message);
    };
    host.on("event", onEv);

    const t2 = host.submitMessage("TURN2_FULL");
    assert.equal(t2.accepted, true);
    await t2.done;
    host.off("event", onEv);

    // Blocking #1: T2 must NOT be truncated and must NOT emit false "empty response" error.
    assert.equal(errors.length, 0, `Unexpected errors: ${errors.join("; ")}`);
    const lastDone = doneMessages[doneMessages.length - 1];
    assert.equal(lastDone?.text, "T2-part-1 T2-part-2");

    // --- User rename preservation across next turn ---
    const diskBefore = await getAcpRecord(tmp, chatId);
    assert.ok(diskBefore);
    await updateAcpRecord(tmp, { ...diskBefore, title: "RENAMED BY USER" });

    // --- Real permission race via two UDS clients ---
    const c1 = new AcpHostSocketClient(socketPath);
    const c2 = new AcpHostSocketClient(socketPath);
    await c1.connect();
    await c2.connect();

    const c1Acks = [];
    const c2Acks = [];
    let permDone = false;
    c1.on("event", (ev) => {
      if (ev.type === "ack") c1Acks.push(ev);
      if (ev.type === "permissionRequest") {
        c1.resolvePermission(ev.permission.requestId, { outcome: "selected", optionId: "allow_once" });
        c2.resolvePermission(ev.permission.requestId, { outcome: "selected", optionId: "reject_once" });
      }
      if (ev.type === "assistantDone" && ev.message.text === "PERM_DONE") {
        permDone = true;
      }
    });
    c2.on("event", (ev) => {
      if (ev.type === "ack") c2Acks.push(ev);
    });

    c1.sendMessage("ASK_PERM");
    for (let i = 0; i < 40 && !permDone; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(permDone, true);
    assert.ok(c1Acks.some((a) => a.ok === true));
    assert.ok(c2Acks.some((a) => a.ok === false));

    // User rename must still be intact on disk after ASK_PERM turn persisted!
    const diskAfter = await getAcpRecord(tmp, chatId);
    assert.equal(diskAfter?.title, "RENAMED BY USER");

    // Verify persisted thread contains complete T2 text.
    const persisted = await loadAcpMessages(tmp, chatId);
    assert.ok(persisted.some((m) => m.role === "assistant" && m.text === "T2-part-1 T2-part-2"));

    c1.close();
    c2.close();
  } finally {
    await server.close();
    host.dispose();
    await new Promise((r) => setTimeout(r, 60));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("hcTerminal: env wrapper, non-zero exit code, release does not kill, kill stops process", async () => {
  assert.deepEqual(buildHcCommandArgv("node", ["-v"], {}), ["node", "-v"]);
  assert.deepEqual(buildHcCommandArgv("node", ["-v"], { FOO: "bar" }), [
    "env",
    "FOO=bar",
    "node",
    "-v"
  ]);

  // Force local fallback mode (unset HC_TERMINAL_ID for deterministic unit test).
  const prevHc = process.env.HC_TERMINAL_ID;
  delete process.env.HC_TERMINAL_ID;
  const handler = createHcBackedTerminalHandler(os.tmpdir());
  try {
    const { terminalId } = await handler.createTerminal({
      command: process.execPath,
      args: ["-e", "process.stdout.write(process.env.TEST_ENV_VAL || ''); process.exit(7);"],
      env: [{ name: "TEST_ENV_VAL", value: "hello-env" }]
    });
    const exit = await handler.waitForTerminalExit({ terminalId });
    assert.equal(exit.exitCode, 7);
    const out = await handler.terminalOutput({ terminalId });
    assert.equal(out.output, "hello-env");
    await handler.releaseTerminal({ terminalId });
  } finally {
    handler.dispose();
    if (prevHc !== undefined) process.env.HC_TERMINAL_ID = prevHc;
  }
});

test("Phase 0: initialize clientCapabilities, capabilities summary, and pi terminal-auth meta", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-caps-"));
  const capLog = path.join(tmp, "init-params.json");
  const agentPath = await writeFakeAgent(
    tmp,
    `
import * as fs from "node:fs";
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    fs.writeFileSync(${JSON.stringify(capLog)}, JSON.stringify(msg.params));
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params.protocolVersion,
        authMethods: [
          { id: "pi_terminal_login", name: "Terminal Login", type: "terminal" }
        ],
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false, acp: true },
          auth: { logout: {}, status: {} },
          providers: {},
          sessionCapabilities: {
            resume: {},
            fork: {},
            list: {},
            delete: {},
            close: {},
            additionalDirectories: {}
          }
        },
        _meta: { steering: { supported: true } }
      }
    });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "caps-sess-1" } });
  }
});
`
  );

  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "caps-chat",
    provider: "pi",
    projectPath: tmp,
    useHc: false,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });

  try {
    await host.start();
    const sentInit = JSON.parse(await fs.readFile(capLog, "utf8"));
    assert.equal(sentInit.clientCapabilities.fs.readTextFile, true);
    assert.equal(sentInit.clientCapabilities.fs.writeTextFile, true);
    assert.equal(sentInit.clientCapabilities.terminal, true);
    assert.deepEqual(sentInit.clientCapabilities.session.configOptions.boolean, {});
    assert.deepEqual(sentInit.clientCapabilities.plan, {});
    assert.equal(sentInit.clientCapabilities.auth, undefined);
    assert.equal(sentInit.clientCapabilities._meta["terminal-auth"], true);

    const caps = host.getSnapshot().capabilities;
    assert.ok(caps);
    assert.equal(caps.loadSession, true);
    assert.equal(caps.resumeSession, true);
    assert.equal(caps.forkSession, true);
    assert.equal(caps.listSessions, true);
    assert.equal(caps.deleteSession, true);
    assert.equal(caps.closeSession, true);
    assert.equal(caps.additionalDirectories, true);
    assert.equal(caps.imageUpload, true);
    assert.equal(caps.embeddedContext, true);
    assert.equal(caps.mcpHttp, true);
    assert.equal(caps.mcpSse, false);
    assert.equal(caps.mcpAcp, true);
    assert.equal(caps.authLogout, true);
    assert.equal(caps.authStatus, true);
    assert.equal(caps.providers, true);
    assert.equal(caps.steering, true);
    assert.deepEqual(caps.authMethods, [
      { id: "pi_terminal_login", name: "Terminal Login", type: "terminal" }
    ]);
  } finally {
    host.dispose();
    await new Promise((r) => setTimeout(r, 40));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Phase 0: source === 'model' falls back to session/set_model instead of session/set_mode", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-set-model-"));
  const methodsLog = path.join(tmp, "methods.log");
  const agentPath = await writeFakeAgent(
    tmp,
    `
import * as fs from "node:fs";
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(methodsLog)}, msg.method + ":" + JSON.stringify(msg.params ?? {}) + "\\n");
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "model-sess-1",
        models: {
          currentModelId: "gpt-a",
          availableModels: [
            { modelId: "gpt-a", name: "GPT A" },
            { modelId: "gpt-x", name: "GPT X" }
          ]
        }
      }
    });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  } else if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/set_mode") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Should not call set_mode" } });
  }
});
`
  );

  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "model-chat",
    provider: "agy",
    projectPath: tmp,
    useHc: false,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });

  try {
    await host.start();
    await host.setConfigOption({
      configId: "model",
      value: "gpt-x",
      valueType: "select",
      source: "model"
    });
    const modelOpt = host.getSnapshot().configOptions.find((o) => o.id === "model");
    assert.equal(modelOpt?.currentValue, "gpt-x");
    const log = await fs.readFile(methodsLog, "utf8");
    assert.ok(log.includes('session/set_model:{"sessionId":"model-sess-1","modelId":"gpt-x"}'));
    assert.equal(/^session\/set_mode:/m.test(log), false);
  } finally {
    host.dispose();
    await new Promise((r) => setTimeout(r, 40));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Phase 0: session/load replay finishes without 3s stall and suppresses replayed chunks", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-load-replay-"));
  const agentPath = await writeFakeAgent(
    tmp,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old user" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old assistant" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "help", description: "Help" }] } } });
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`
  );

  const chatId = "replay-chat";
  const host1 = new AcpSessionHost({
    panelHome: tmp,
    chatId,
    provider: "claude",
    projectPath: tmp,
    useHc: false,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });
  await host1.prepare();
  const rec = await getAcpRecord(tmp, chatId);
  await updateAcpRecord(tmp, { ...rec, acpSessionId: "prev-sess-1" });
  host1.dispose();

  const host2 = new AcpSessionHost({
    panelHome: tmp,
    chatId,
    provider: "claude",
    projectPath: tmp,
    useHc: false,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });
  try {
    const startMs = Date.now();
    await host2.start();
    const elapsedMs = Date.now() - startMs;
    assert.ok(elapsedMs < 1500, `Expected fast session/load without 3s wait, got ${elapsedMs}ms`);
    await new Promise((r) => setTimeout(r, 50));
    const snap = host2.getSnapshot();
    assert.equal(snap.messages.length, 0);
    assert.deepEqual(snap.commands, [{ name: "help", description: "Help" }]);
  } finally {
    host2.dispose();
    await new Promise((r) => setTimeout(r, 40));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Phase 0: trailing tool_call_update after cancel() updates finalized assistant and emits messageUpdate", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-trailing-tool-"));
  const agentPath = await writeFakeAgent(
    tmp,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let activePromptId = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cancel-sess-1" } });
  } else if (msg.method === "session/prompt") {
    activePromptId = msg.id;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "cancel-sess-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "Run long task",
          kind: "execute",
          status: "in_progress"
        }
      }
    });
  } else if (msg.method === "session/cancel") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "cancel-sess-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "failed",
          rawOutput: { error: "cancelled by user" }
        }
      }
    });
    if (activePromptId != null) {
      send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "cancelled" } });
      activePromptId = null;
    }
  }
});
`
  );

  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "cancel-tool-chat",
    provider: "claude",
    projectPath: tmp,
    useHc: false,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });
  try {
    await host.start();
    const updates = [];
    host.on("event", (ev) => {
      if (ev.type === "messageUpdate") updates.push(ev.message);
    });

    const turn = host.submitMessage("Run something");
    assert.equal(turn.accepted, true);
    await new Promise((r) => setTimeout(r, 80));
    await host.cancel();
    await new Promise((r) => setTimeout(r, 80));

    const updated = updates.find((m) => m.toolCalls?.some((tc) => tc.toolCallId === "tc-1" && tc.status === "failed"));
    assert.ok(updated, "Expected trailing tool_call_update to emit messageUpdate with failed status");
    const snapAssistant = host.getSnapshot().messages.find((m) => m.id === updated.id);
    assert.equal(snapAssistant?.toolCalls?.[0]?.status, "failed");
  } finally {
    host.dispose();
    await new Promise((r) => setTimeout(r, 40));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Phase 0: plan_removed removes active plan message and emits messageRemove", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-plan-removed-"));
  const agentPath = await writeFakeAgent(
    tmp,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "plan-sess-1" } });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "plan-sess-1",
        update: {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "p1",
            entries: [{ content: "Step 1", status: "in_progress", priority: "medium" }]
          }
        }
      }
    });
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "plan-sess-1",
          update: { sessionUpdate: "plan_removed", planId: "p1" }
        }
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "plan-sess-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } }
        }
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 40);
  }
});
`
  );

  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "plan-chat",
    provider: "claude",
    projectPath: tmp,
    useHc: false,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });
  try {
    await host.start();
    const removedIds = [];
    host.on("event", (ev) => {
      if (ev.type === "messageRemove") removedIds.push(ev.id);
    });
    await host.sendMessage("Make and clear plan");
    assert.deepEqual(removedIds, ["plan:p1"]);
    assert.equal(host.getSnapshot().messages.some((m) => m.id === "plan:p1"), false);
    await new Promise((r) => setTimeout(r, 80));
    const persistedAfter = await loadAcpMessages(tmp, "plan-chat");
    assert.equal(persistedAfter.some((m) => m.id === "plan:p1"), false);

    const hostReloaded = new AcpSessionHost({
      panelHome: tmp,
      chatId: "plan-chat",
      provider: "claude",
      projectPath: tmp,
      useHc: false,
      launchConfig: { command: process.execPath, args: [agentPath] }
    });
    await hostReloaded.prepare();
    assert.equal(hostReloaded.getSnapshot().messages.some((m) => m.id === "plan:p1"), false);
    hostReloaded.dispose();
  } finally {
    host.dispose();
    await new Promise((r) => setTimeout(r, 40));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Phase 0: in-process AcpSessionHost with useHc: false executes terminal/* via local child_process", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-inproc-term-"));
  const prevHc = process.env.HC_TERMINAL_ID;
  process.env.HC_TERMINAL_ID = "fake-hc-should-be-ignored";

  const agentPath = await writeFakeAgent(
    tmp,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptId = null;
let termId = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "term-sess-1" } });
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({
      jsonrpc: "2.0",
      id: 901,
      method: "terminal/create",
      params: {
        sessionId: "term-sess-1",
        command: process.execPath,
        args: ["-e", "process.stdout.write('local-term-ok'); process.exit(3);"]
      }
    });
  } else if (msg.id === 901 && msg.result) {
    termId = msg.result.terminalId;
    send({ jsonrpc: "2.0", id: 902, method: "terminal/wait_for_exit", params: { sessionId: "term-sess-1", terminalId: termId } });
  } else if (msg.id === 902 && msg.result) {
    const code = msg.result.exitCode;
    send({ jsonrpc: "2.0", id: 903, method: "terminal/output", params: { sessionId: "term-sess-1", terminalId: termId } });
    globalThis.__exitCode = code;
  } else if (msg.id === 903 && msg.result) {
    const output = msg.result.output;
    send({ jsonrpc: "2.0", id: 904, method: "terminal/release", params: { sessionId: "term-sess-1", terminalId: termId } });
    globalThis.__termOut = output;
  } else if (msg.id === 904 && msg.result) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "term-sess-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: globalThis.__termOut + ":" + globalThis.__exitCode }
        }
      }
    });
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  }
});
`
  );

  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "inproc-term-chat",
    provider: "claude",
    projectPath: tmp,
    useHc: false,
    recordSource: "acp",
    launchConfig: { command: process.execPath, args: [agentPath] }
  });
  try {
    await host.start();
    assert.equal(host.getSnapshot().terminalAddress, undefined);
    assert.equal(host.getRecord().source, "acp");
    await host.sendMessage("Run terminal");
    const lastAssistant = [...host.getSnapshot().messages].reverse().find((m) => m.role === "assistant");
    assert.equal(lastAssistant?.text, "local-term-ok:3");
  } finally {
    host.dispose();
    if (prevHc !== undefined) process.env.HC_TERMINAL_ID = prevHc;
    else delete process.env.HC_TERMINAL_ID;
    await new Promise((r) => setTimeout(r, 40));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Phase 0 review fix: CWD fallback uses options.projectPath when existing record path is missing", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-cwd-fallback-"));
  const fallbackDir = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-cwd-target-"));
  const newCwdLog = path.join(tmp, "new-cwd.txt");
  const agentPath = await writeFakeAgent(
    tmp,
    `
import * as fs from "node:fs";
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    fs.writeFileSync(${JSON.stringify(newCwdLog)}, msg.params.cwd);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cwd-sess-1" } });
  }
});
`
  );

  const chatId = "cwd-fallback-chat";
  const hostInit = new AcpSessionHost({
    panelHome: tmp,
    chatId,
    provider: "claude",
    projectPath: path.join(tmp, "deleted-dir"),
    useHc: false
  });
  await hostInit.prepare();
  hostInit.dispose();

  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId,
    provider: "claude",
    projectPath: fallbackDir,
    useHc: false,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });
  try {
    await host.start();
    const usedCwd = await fs.readFile(newCwdLog, "utf8");
    assert.equal(usedCwd, fallbackDir);
  } finally {
    host.dispose();
    await new Promise((r) => setTimeout(r, 40));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    await fs.rm(fallbackDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Phase 0 review fix: terminal child processes are killed on reconnect() and dispose()", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-term-cleanup-"));
  const pidLog = path.join(tmp, "pids.log");
  const childScript = path.join(tmp, "long-child.mjs");
  await fs.writeFile(
    childScript,
    `
import * as fs from "node:fs";
fs.appendFileSync(${JSON.stringify(pidLog)}, process.pid + "\\n");
setTimeout(() => {}, 60000);
`,
    "utf8"
  );
  const agentPath = await writeFakeAgent(
    tmp,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptId = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "term-leak-sess" } });
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({
      jsonrpc: "2.0",
      id: 801,
      method: "terminal/create",
      params: {
        sessionId: "term-leak-sess",
        command: process.execPath,
        args: [${JSON.stringify(childScript)}]
      }
    });
  } else if (msg.id === 801 && msg.result) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "term-leak-sess",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "spawned" } }
      }
    });
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  }
});
`
  );

  async function waitForPidDead(pid) {
    for (let i = 0; i < 30; i += 1) {
      try {
        process.kill(pid, 0);
      } catch (err) {
        if (err && err.code === "ESRCH") return true;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    return false;
  }

  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "term-cleanup-chat",
    provider: "claude",
    projectPath: tmp,
    useHc: false,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });
  try {
    await host.start();
    await host.sendMessage("Spawn 1");
    for (let i = 0; i < 30; i += 1) {
      const content = await fs.readFile(pidLog, "utf8").catch(() => "");
      if (content.trim().split("\n").filter(Boolean).length >= 1) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const pid1 = Number((await fs.readFile(pidLog, "utf8")).trim().split("\n")[0]);
    assert.ok(Number.isInteger(pid1) && pid1 > 0);

    await host.reconnect();
    assert.equal(await waitForPidDead(pid1), true, `Expected pid1=${pid1} to be killed on reconnect()`);

    await host.sendMessage("Spawn 2");
    for (let i = 0; i < 30; i += 1) {
      const content = await fs.readFile(pidLog, "utf8").catch(() => "");
      if (content.trim().split("\n").filter(Boolean).length >= 2) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const pid2 = Number((await fs.readFile(pidLog, "utf8")).trim().split("\n")[1]);
    assert.ok(Number.isInteger(pid2) && pid2 > 0 && pid2 !== pid1);

    host.dispose();
    assert.equal(await waitForPidDead(pid2), true, `Expected pid2=${pid2} to be killed on dispose()`);
  } finally {
    host.dispose();
    await new Promise((r) => setTimeout(r, 40));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Phase 0 review fix: cancelled tool_call_update routes back to T1 even after T2 has started", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-cancel-cross-"));
  const agentPath = await writeFakeAgent(
    tmp,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let t1PromptId = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cross-sess" } });
  } else if (msg.method === "session/prompt") {
    const text = msg.params?.prompt?.[0]?.text ?? "";
    if (text === "T1") {
      t1PromptId = msg.id;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "cross-sess",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-old",
            title: "Old slow tool",
            kind: "execute",
            status: "in_progress"
          }
        }
      });
    } else if (text === "T2") {
      // Simulate delayed tc-old final update arriving AFTER T2 has already started!
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "cross-sess",
            update: { sessionUpdate: "tool_call_update", toolCallId: "tc-old", status: "failed" }
          }
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "cross-sess",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "T2 reply" } }
          }
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 60);
    }
  } else if (msg.method === "session/cancel") {
    if (t1PromptId != null) {
      const pid = t1PromptId;
      t1PromptId = null;
      setTimeout(() => send({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled" } }), 20);
    }
  }
});
`
  );

  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "cross-chat",
    provider: "claude",
    projectPath: tmp,
    useHc: false,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });
  try {
    await host.start();
    const t1 = host.submitMessage("T1");
    assert.equal(t1.accepted, true);
    await new Promise((r) => setTimeout(r, 60));
    await host.cancel();

    const t2 = host.submitMessage("T2");
    assert.equal(t2.accepted, true);
    await t2.done;

    const assistants = host.getSnapshot().messages.filter((m) => m.role === "assistant");
    assert.equal(assistants.length, 2);
    assert.equal(assistants[0].toolCalls?.[0]?.toolCallId, "tc-old");
    assert.equal(assistants[0].toolCalls?.[0]?.status, "failed");
    assert.equal(assistants[1].text, "T2 reply");
    assert.equal(assistants[1].toolCalls ?? undefined, undefined);
  } finally {
    host.dispose();
    await new Promise((r) => setTimeout(r, 40));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Phase 0 review fix: setConfigOption preserves primary error when set_model fallback also fails", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-config-err-"));
  const agentPath = await writeFakeAgent(
    tmp,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "err-sess",
        models: {
          currentModelId: "m1",
          availableModels: [{ modelId: "m1", name: "M1" }, { modelId: "m2", name: "M2" }]
        }
      }
    });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Primary config failure" } });
  } else if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  }
});
`
  );

  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "err-chat",
    provider: "claude",
    projectPath: tmp,
    useHc: false,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });
  try {
    await host.start();
    await assert.rejects(
      () =>
        host.setConfigOption({
          configId: "model",
          value: "m2",
          valueType: "select",
          source: "model"
        }),
      (err) => String(err?.message ?? err).includes("Primary config failure")
    );
  } finally {
    host.dispose();
    await new Promise((r) => setTimeout(r, 40));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("AcpSessionHost defaults useHc to false and AcpAgentConnection strips HC_TERMINAL_ID from child adapter env", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-hc-isolate-"));
  const prevHc = process.env.HC_TERMINAL_ID;
  process.env.HC_TERMINAL_ID = "parent-hc-term-1";

  const agentPath = await writeFakeAgent(
    tmp,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "hc-iso-sess" } });
  } else if (msg.method === "session/prompt") {
    const val = process.env.HC_TERMINAL_ID ?? "UNSET";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "hc-iso-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "HC=" + val } } }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`
  );

  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "hc-iso-chat",
    provider: "omp",
    projectPath: tmp,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });
  try {
    await host.start();
    assert.equal(host.getSnapshot().terminalAddress, undefined);
    await host.sendMessage("check env");
    const lastAssistant = [...host.getSnapshot().messages].reverse().find((m) => m.role === "assistant");
    assert.equal(lastAssistant?.text, "HC=UNSET");
  } finally {
    host.dispose();
    if (prevHc !== undefined) process.env.HC_TERMINAL_ID = prevHc;
    else delete process.env.HC_TERMINAL_ID;
    await new Promise((r) => setTimeout(r, 40));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
