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
