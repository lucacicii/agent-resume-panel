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
  getAcpRecord,
  loadAcpMessages
} from "../dist/index.js";

async function writeEchoAgent(dir) {
  const scriptPath = path.join(dir, "echo-agent.mjs");
  const body = `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "echo-sess-1" } });
  } else if (msg.method === "session/prompt") {
    const blocks = msg.params?.prompt || [];
    const combined = blocks.map((b) => b.text || "").join(" || ");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "RECEIVED: " + combined } }
      }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  await fs.writeFile(scriptPath, body, "utf8");
  return scriptPath;
}

test("pipeline_event Persist-Before-Ack, suppressUserEcho, and append-only annotateMessage", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-acp-pipeline-"));
  const agentPath = await writeEchoAgent(tmp);
  const socketPath = acpHostSocketPath(tmp, "pipe-chat");
  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "pipe-chat",
    provider: "claude",
    projectPath: tmp,
    title: "Long Chat",
    recordSource: "long-chat",
    socketPath,
    launchConfig: { command: process.execPath, args: [agentPath] }
  });

  await host.prepare();
  const server = new AcpHostUdsServer(host, socketPath);
  await server.start();

  try {
    await host.connectAgent();
    const client = new AcpHostSocketClient(socketPath);
    await client.connect();

    const waitReady = () =>
      new Promise((resolve) => {
        const onEv = (ev) => {
          if (ev.type === "status" && ev.status === "ready" && !ev.isRunning) {
            client.off("event", onEv);
            resolve();
          }
        };
        client.on("event", onEv);
      });

    // 1. Normal user message with contextPrefix (prefix injected to LLM, NOT saved in user bubble).
    const r1 = waitReady();
    const ack1 = await client.sendMessage("Fix login bug", [], {
      contextPrefix: "[Long Chat Pipeline Context]\nActive pipelines: none",
      messageKind: "user"
    });
    assert.equal(ack1.ok, true);
    await r1;

    let stored = await loadAcpMessages(tmp, "pipe-chat");
    const userMsg = stored.find((m) => m.role === "user");
    assert.ok(userMsg);
    assert.equal(userMsg.text, "Fix login bug");
    const firstAssistant = stored.find((m) => m.role === "assistant");
    assert.ok(firstAssistant?.text.includes("[Long Chat Pipeline Context]"));
    const recAfterUser = await getAcpRecord(tmp, "pipe-chat");
    assert.equal(recAfterUser?.messageCount, 1);
    assert.equal(recAfterUser?.title, "Long Chat");

    // 2. Append-only annotateMessage broadcasts messageUpdate and persists full message with pipelineId.
    const updates = [];
    client.on("event", (ev) => {
      if (ev.type === "messageUpdate") {
        updates.push(ev.message);
      }
    });
    const annAck = await client.annotateMessage(userMsg.id, "p_login");
    assert.equal(annAck.ok, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(updates.some((m) => m.id === userMsg.id && m.pipelineId === "p_login"));
    stored = await loadAcpMessages(tmp, "pipe-chat");
    const annotated = stored.find((m) => m.id === userMsg.id);
    assert.equal(annotated?.pipelineId, "p_login");
    assert.equal(annotated?.text, "Fix login bug");

    // 3. pipeline_event: Persist-Before-Ack guarantees system message + wakeupEventIds on disk BEFORE ack returns;
    //    does NOT increment messageCount or overwrite title, and sends full contextPrefix to LLM.
    const r2 = waitReady();
    const ack2 = await client.sendMessage("Worker t1 finished", [], {
      contextPrefix: "[Pipeline Events Batch]\neventId=wk_1 | FULL_PAYLOAD_SECRET",
      pipelineId: "p_login",
      messageKind: "pipeline_event",
      wakeupEventIds: ["wk_1"]
    });
    assert.equal(ack2.ok, true);
    // Immediately after ack returns, system record MUST already be persisted on disk!
    const storedImmediately = await loadAcpMessages(tmp, "pipe-chat");
    const sysEvent = storedImmediately.find((m) => m.messageKind === "pipeline_event");
    assert.ok(sysEvent, "pipeline_event system message must be persisted before ack");
    assert.equal(sysEvent.role, "system");
    assert.equal(sysEvent.text, "Worker t1 finished");
    assert.deepEqual(sysEvent.wakeupEventIds, ["wk_1"]);
    assert.equal(sysEvent.text.includes("FULL_PAYLOAD_SECRET"), false);
    await r2;

    const recAfterEvent = await getAcpRecord(tmp, "pipe-chat");
    assert.equal(recAfterEvent?.messageCount, 1);
    assert.equal(recAfterEvent?.title, "Long Chat");
    stored = await loadAcpMessages(tmp, "pipe-chat");
    const wakeupReply = stored.filter((m) => m.role === "assistant").at(-1);
    assert.ok(wakeupReply?.text.includes("FULL_PAYLOAD_SECRET"));

    // 4. suppressUserEcho: skips user bubble persistence, messageCount increment, and autoTitle.
    const r3 = waitReady();
    const ack3 = await client.sendMessage("[Execute routed user request]", [], {
      contextPrefix: "[User Selected Pipeline]\nOriginal user message: Fix login bug",
      pipelineId: "p_login",
      suppressUserEcho: true
    });
    assert.equal(ack3.ok, true);
    await r3;

    stored = await loadAcpMessages(tmp, "pipe-chat");
    assert.equal(stored.filter((m) => m.role === "user").length, 1);
    const recAfterReplay = await getAcpRecord(tmp, "pipe-chat");
    assert.equal(recAfterReplay?.messageCount, 1);

    client.close();
  } finally {
    await server.close();
    host.dispose();
    await new Promise((r) => setTimeout(r, 60));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
