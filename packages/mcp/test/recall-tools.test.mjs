import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { catalogDbPath, searchIndexDbPath } from "@agent-resume/core";
import { createAgentResumeMcpServer } from "../dist/index.js";
import { DISPATCH_CHAT_ENV } from "../dist/dispatchTools.js";
import { searchLongChatMessages } from "../dist/recallTools.js";

function parseToolJson(result) {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

test("searchLongChatMessages ranks multi-term matches and extracts snippets", () => {
  const messages = [
    { id: "m1", timestamp: 1_000, role: "user", text: "请帮我看下 dispatch_task 的报错" },
    { id: "m2", timestamp: 2_000, role: "assistant", text: "dispatch_task 报错是因为 Herdr daemon 没启动。" },
    { id: "m3", timestamp: 3_000, role: "assistant", text: "无关内容：今天天气不错。" },
    { id: "m4", timestamp: 4_000, role: "user", text: "之前聊过的 kv cache 方案怎么定的？" }
  ];
  const hits = searchLongChatMessages(messages, "dispatch_task 报错", 5);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].messageId, "m2");
  assert.deepEqual(hits[0].matchedTerms.sort(), ["dispatch_task", "报错"].sort());
  assert.match(hits[0].snippet, /Herdr daemon/);
  assert.equal(hits[0].timestampIso, new Date(2_000).toISOString());
  assert.equal(hits[0].role, "assistant");

  const zhHits = searchLongChatMessages(messages, "之前聊过的 kv cache 方案", 5);
  assert.ok(zhHits.some((hit) => hit.messageId === "m4"));
  assert.equal(searchLongChatMessages(messages, "   ", 5).length, 0);
});

test("recall_history searches this Long Chat's persisted thread over MCP", async () => {
  const panelHome = await fs.mkdtemp(path.join("/tmp", "ard-"));
  const chatId = "chat-long-1";
  const threadPath = path.join(panelHome, "acp", "threads", `${chatId}.jsonl`);
  await fs.mkdir(path.dirname(threadPath), { recursive: true });
  const rows = [
    { id: "m1", timestamp: 1_000, role: "user", text: "把 KV cache 方案记录下来" },
    { id: "m2", timestamp: 2_000, role: "assistant", text: "已记录：Long Chat 采用有界上下文装配。" },
    { id: "m3", timestamp: 3_000, role: "user", text: "检查 dispatch_task 报错" }
  ];
  await fs.writeFile(threadPath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");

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
    client = new Client({ name: "recall-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const listed = (await client.listTools()).tools.map((tool) => tool.name);
    assert.ok(listed.includes("recall_history"));

    const result = parseToolJson(
      await client.callTool({ name: "recall_history", arguments: { query: "KV cache 方案" } })
    );
    assert.equal(result.scope, "chat");
    assert.equal(result.totalMessages, 3);
    assert.ok(result.hits.some((hit) => hit.messageId === "m1"));
    assert.match(result.hits[0].snippet, /KV cache/);

    const allResult = parseToolJson(
      await client.callTool({ name: "recall_history", arguments: { query: "dispatch_task 报错", scope: "all", limit: 2 } })
    );
    assert.equal(allResult.scope, "all");
    assert.deepEqual(allResult.relatedSessions, []);
    assert.match(allResult.hint, /get_session/);
    assert.ok(allResult.hits.some((hit) => hit.messageId === "m3"));

    const fullMsg = parseToolJson(
      await client.callTool({ name: "recall_get_message", arguments: { message_id: "m2" } })
    );
    assert.equal(fullMsg.messageId, "m2");
    assert.match(fullMsg.text, /有界上下文装配/);
  } finally {
    if (client) await client.close();
    if (server) await server.close();
    if (previousChatId === undefined) delete process.env[DISPATCH_CHAT_ENV];
    else process.env[DISPATCH_CHAT_ENV] = previousChatId;
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});

test("recall_history supports offset pagination, time bounds, and recall_get_message for long hits", async () => {
  const panelHome = await fs.mkdtemp(path.join("/tmp", "ard-"));
  const chatId = "chat-long-paginate";
  const threadPath = path.join(panelHome, "acp", "threads", `${chatId}.jsonl`);
  await fs.mkdir(path.dirname(threadPath), { recursive: true });
  const rows = [
    {
      id: "day1",
      timestamp: 1_000,
      role: "user",
      text: `关于 sqlite 的配置说明。${"填充内容 ".repeat(120)}最终决定：sqlite 必须开启 WAL 模式。`
    }
  ];
  for (let index = 1; index <= 25; index += 1) {
    rows.push({
      id: `day${index + 1}`,
      timestamp: 2_000 + index * 1_000,
      role: "assistant",
      text: `第 ${index} 天例行检查 sqlite 状态正常。`
    });
  }
  await fs.writeFile(threadPath, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");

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
    client = new Client({ name: "recall-paginate-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const page1 = parseToolJson(
      await client.callTool({ name: "recall_history", arguments: { query: "sqlite", limit: 20, offset: 0 } })
    );
    assert.equal(page1.totalHits, 26);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.hits.some((hit) => hit.messageId === "day1"), false);

    const page2 = parseToolJson(
      await client.callTool({ name: "recall_history", arguments: { query: "sqlite", limit: 20, offset: 20 } })
    );
    assert.equal(page2.hasMore, false);
    assert.equal(page2.hits.some((hit) => hit.messageId === "day1"), true);

    const bounded = parseToolJson(
      await client.callTool({ name: "recall_history", arguments: { query: "sqlite", before: 1_500 } })
    );
    assert.equal(bounded.totalHits, 1);
    assert.equal(bounded.hits[0].messageId, "day1");

    const full = parseToolJson(
      await client.callTool({ name: "recall_get_message", arguments: { message_id: "day1" } })
    );
    assert.match(full.text, /WAL 模式/);
  } finally {
    if (client) await client.close();
    if (server) await server.close();
    if (previousChatId === undefined) delete process.env[DISPATCH_CHAT_ENV];
    else process.env[DISPATCH_CHAT_ENV] = previousChatId;
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});
