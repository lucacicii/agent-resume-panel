import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  catalogDbPath,
  dispatchBridgeEntryPath,
  dispatchSocketPath,
  searchIndexDbPath
} from "@agent-resume/core";
import { createAgentResumeMcpServer } from "../dist/index.js";
import { DISPATCH_CHAT_ENV } from "../dist/dispatchTools.js";

function parseToolJson(result) {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

test("dispatch tools forward RPCs to the dispatch bridge with the chat id", async () => {
  const panelHome = await fs.mkdtemp(path.join("/tmp", "ard-"));
  const tmpRoot = panelHome;
  const socketPath = dispatchSocketPath(panelHome, "chat-long-1");
  const requests = [];
  let failNext = false;
  const sockets = new Set();

  const bridge = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const request = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        requests.push(request);
        const response = failNext
          ? { id: request.id, error: "Herdr daemon is not running." }
          : { id: request.id, result: { ok: true, method: request.method, params: request.params } };
        failNext = false;
        socket.write(`${JSON.stringify(response)}\n`);
        newline = buffer.indexOf("\n");
      }
    });
  });
  await new Promise((resolve) => bridge.listen(socketPath, resolve));

  const previousChatId = process.env[DISPATCH_CHAT_ENV];
  process.env[DISPATCH_CHAT_ENV] = "chat-long-1";
  let client;
  let server;
  try {
    server = createAgentResumeMcpServer({
      panelHome,
      catalogDbPath: catalogDbPath(panelHome),
      searchIndexDbPath: searchIndexDbPath(panelHome),
      pluginSettings: { homes: {}, configuredHomes: {}, options: {} }
    });
    client = new Client({ name: "dispatch-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const listed = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of [
      "dispatch_task",
      "list_tasks",
      "wait_task",
      "read_task",
      "send_task",
      "stop_task",
      "recall_history",
      "recall_get_message",
      "search_agent_resume",
      "list_projects",
      "create_note",
      "generate_report"
    ]) {
      assert.ok(listed.includes(name), `missing tool ${name}`);
    }
    assert.ok(listed.length >= 41, `expected all agent-resume-panel tools, got: ${listed.join(", ")}`);

    const dispatched = parseToolJson(
      await client.callTool({
        name: "dispatch_task",
        arguments: { project_path: "/repo/a", prompt: "fix tests", provider: "omp", name: "w1" }
      })
    );
    assert.equal(dispatched.method, "dispatch_task");
    assert.deepEqual(dispatched.params, {
      chatId: "chat-long-1",
      projectPath: "/repo/a",
      prompt: "fix tests",
      provider: "omp",
      name: "w1"
    });

    const fallback = parseToolJson(
      await client.callTool({ name: "dispatch_task", arguments: { prompt: "use selected project" } })
    );
    assert.equal(fallback.params.chatId, "chat-long-1");
    assert.equal(fallback.params.prompt, "use selected project");
    assert.equal("projectPath" in fallback.params, false);

    const aliased = parseToolJson(
      await client.callTool({
        name: "dispatch_task",
        arguments: { project_path: "/repo/a", prompt: "fix ui", provider: "claude-code" }
      })
    );
    assert.equal(aliased.params.provider, "claude");

    const listedTasks = parseToolJson(
      await client.callTool({ name: "list_tasks", arguments: { status: "working" } })
    );
    assert.deepEqual(listedTasks.params, { chatId: "chat-long-1", status: "working" });

    const stoppedTasks = parseToolJson(
      await client.callTool({ name: "list_tasks", arguments: { status: "stopped" } })
    );
    assert.deepEqual(stoppedTasks.params, { chatId: "chat-long-1", status: "stopped" });

    const waited = parseToolJson(
      await client.callTool({ name: "wait_task", arguments: { task_id: "t1", timeout_sec: 30, preview_chars: 800 } })
    );
    assert.deepEqual(waited.params, { chatId: "chat-long-1", taskId: "t1", timeoutSec: 30, previewChars: 800 });

    const read = parseToolJson(
      await client.callTool({ name: "read_task", arguments: { task_id: "t1", lines: 12 } })
    );
    assert.deepEqual(read.params, { chatId: "chat-long-1", taskId: "t1", lines: 12 });

    const sent = parseToolJson(
      await client.callTool({
        name: "send_task",
        arguments: { task_id: "t1", text: "address review findings", file_path: "/tmp/review.md" }
      })
    );
    assert.deepEqual(sent.params, {
      chatId: "chat-long-1",
      taskId: "t1",
      text: "address review findings",
      filePath: "/tmp/review.md"
    });

    const stopped = parseToolJson(
      await client.callTool({ name: "stop_task", arguments: { task_id: "t1" } })
    );
    assert.deepEqual(stopped.params, { chatId: "chat-long-1", taskId: "t1" });

    assert.deepEqual(
      requests.map((request) => request.method),
      ["dispatch_task", "dispatch_task", "dispatch_task", "list_tasks", "list_tasks", "wait_task", "read_task", "send_task", "stop_task"]
    );

    failNext = true;
    const failed = await client.callTool({ name: "list_tasks", arguments: {} });
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /Herdr daemon is not running/);
  } finally {
    if (client && server) {
      await Promise.all([client.close(), server.close()]);
    }
    if (previousChatId === undefined) {
      delete process.env[DISPATCH_CHAT_ENV];
    } else {
      process.env[DISPATCH_CHAT_ENV] = previousChatId;
    }
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise((resolve) => bridge.close(resolve));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("dispatch tools are not registered without the chat id env", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-mcp-dispatch-off-"));
  const previousChatId = process.env[DISPATCH_CHAT_ENV];
  delete process.env[DISPATCH_CHAT_ENV];
  let client;
  let server;
  try {
    server = createAgentResumeMcpServer({
      panelHome: tmpRoot,
      catalogDbPath: catalogDbPath(tmpRoot),
      searchIndexDbPath: searchIndexDbPath(tmpRoot),
      pluginSettings: { homes: {}, configuredHomes: {}, options: {} }
    });
    client = new Client({ name: "dispatch-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const listed = (await client.listTools()).tools.map((tool) => tool.name);
    assert.equal(listed.some((name) => name === "dispatch_task"), false);
    assert.equal(listed.some((name) => name === "recall_history"), false);
  } finally {
    if (client && server) {
      await Promise.all([client.close(), server.close()]);
    }
    if (previousChatId !== undefined) {
      process.env[DISPATCH_CHAT_ENV] = previousChatId;
    }
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("dispatch tools fail over across multiple VS Code window bridges when the newest window closes", async () => {
  const panelHome = await fs.mkdtemp(path.join("/tmp", "ard-mw-"));
  const chatId = "chat-long-shared";
  const sockA = dispatchSocketPath(panelHome, chatId, "winA");
  const sockB = dispatchSocketPath(panelHome, chatId, "winB");
  const entryA = dispatchBridgeEntryPath(panelHome, chatId, "winA");
  const entryB = dispatchBridgeEntryPath(panelHome, chatId, "winB");

  const startMockBridge = async (socketPath, label) => {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        let nl = buffer.indexOf("\n");
        while (nl >= 0) {
          const req = JSON.parse(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
          socket.write(`${JSON.stringify({ id: req.id, result: { window: label, method: req.method } })}\n`);
          nl = buffer.indexOf("\n");
        }
      });
    });
    await new Promise((resolve) => server.listen(socketPath, resolve));
    return {
      close: async () => {
        for (const s of sockets) s.destroy();
        await new Promise((resolve) => server.close(resolve));
      }
    };
  };

  const bridgeA = await startMockBridge(sockA, "A");
  const bridgeB = await startMockBridge(sockB, "B");
  await fs.mkdir(path.dirname(entryA), { recursive: true });
  await fs.writeFile(entryA, JSON.stringify({ chatId, socketPath: sockA, pid: process.pid, updatedAt: 1_000 }));
  await fs.writeFile(entryB, JSON.stringify({ chatId, socketPath: sockB, pid: process.pid, updatedAt: 2_000 }));

  const previousChatId = process.env[DISPATCH_CHAT_ENV];
  process.env[DISPATCH_CHAT_ENV] = chatId;
  let client;
  let server;
  try {
    server = createAgentResumeMcpServer({
      panelHome,
      catalogDbPath: catalogDbPath(panelHome),
      searchIndexDbPath: searchIndexDbPath(panelHome),
      pluginSettings: { homes: {}, configuredHomes: {}, options: {} }
    });
    client = new Client({ name: "dispatch-mw-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // Most recently active window B handles the request first.
    const fromB = parseToolJson(await client.callTool({ name: "list_tasks", arguments: {} }));
    assert.equal(fromB.window, "B");

    // Simulate window B closing (leaving stale entry or removed entry): automatically fails over to window A.
    await bridgeB.close();
    const fromA = parseToolJson(await client.callTool({ name: "list_tasks", arguments: {} }));
    assert.equal(fromA.window, "A");
  } finally {
    if (client && server) {
      await Promise.all([client.close(), server.close()]);
    }
    if (previousChatId === undefined) delete process.env[DISPATCH_CHAT_ENV];
    else process.env[DISPATCH_CHAT_ENV] = previousChatId;
    await bridgeA.close();
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});
