import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  LONG_CHAT_SESSION_CHAR_LIMIT,
  LONG_CHAT_SESSION_TOKEN_BUDGET,
  LONG_CHAT_SESSION_USAGE_GROWTH_LIMIT,
  LONG_CHAT_SUMMARY_FANOUT,
  LONG_CHAT_WORKING_SET_MAX_CHARS,
  AcpSessionHost,
  appendLongChatFacts,
  appendSummaryNode,
  assembleLongChatContext,
  buildLongChatRetrievalContext,
  createEmptyLongChatMemory,
  extractLongChatFacts,
  isLongChatCompactError,
  isLongChatCompactSkipped,
  loadAcpMessages,
  loadLongChatMemory,
  longChatMemoryMarkdownPath,
  longChatMemoryPath,
  selectUnsummarizedLongChatMessages,
  shouldCompactLongChat,
  shouldUpdateLongChatMemory,
  summarizeLongChatMessages
} from "../dist/index.js";

function message(id, role, text, timestamp = Number(id.replace(/\D/g, "")) || 1) {
  return { id, role, text, timestamp };
}

test("Long Chat summary tree rolls up into higher-level nodes", () => {
  const memory = createEmptyLongChatMemory("chat-1");
  for (let index = 0; index < LONG_CHAT_SUMMARY_FANOUT + 1; index += 1) {
    appendSummaryNode(memory, `summary ${index}`, 2, 1000 + index);
  }
  const level1 = memory.summaryNodes.filter((node) => node.level === 1);
  const level2 = memory.summaryNodes.filter((node) => node.level === 2);
  assert.equal(level1.length, 1);
  assert.equal(level2.length, 1);
  assert.equal(level2[0].count, LONG_CHAT_SUMMARY_FANOUT * 2);
  assert.match(level2[0].text, /summary 0/);
  assert.match(level2[0].text, /summary 5/);
});

test("Long Chat summary rollup preserves both halves of large child nodes", () => {
  const memory = createEmptyLongChatMemory("chat-roll");
  for (let index = 0; index < LONG_CHAT_SUMMARY_FANOUT + 1; index += 1) {
    appendSummaryNode(memory, `HEAD-${index} ${"x".repeat(3800)} TAIL-${index}`, 1, 1000 + index);
  }
  const level2 = memory.summaryNodes.filter((node) => node.level === 2);
  assert.equal(level2.length, 1);
  assert.ok(level2[0].text.length <= 4000);
  assert.match(level2[0].text, /HEAD-0/);
  assert.match(level2[0].text, /TAIL-0/);
  assert.match(level2[0].text, /HEAD-5/);
});

test("Long Chat context assembly is bounded and retrieves relevant older messages", () => {
  const memory = createEmptyLongChatMemory("chat-2");
  appendSummaryNode(memory, "User chose SQLite for the dispatch queue.", 4, 100);
  const archived = [message("m-important", "user", "The alpha migration must keep the legacy token column.")];
  for (let index = 0; index < 30; index += 1) {
    archived.push(message(`m${index}`, index % 2 === 0 ? "user" : "assistant", `filler message ${index} ${"x".repeat(300)}`));
  }
  const context = assembleLongChatContext({
    memory,
    archivedMessages: archived,
    query: "alpha migration token",
    maxChars: 1500
  });
  assert.ok(context.length <= 1500, `context length ${context.length}`);
  assert.match(context, /SQLite for the dispatch queue/);
  assert.match(context, /legacy token column/);
  assert.ok(context.length <= LONG_CHAT_WORKING_SET_MAX_CHARS);
});

test("Long Chat extracts structured facts and pins them into bounded context", () => {
  const memory = createEmptyLongChatMemory("chat-facts");
  const messages = [
    message("m1", "user", "我们决定使用 SQLite 作为调度队列。"),
    message("m2", "user", "偏好：回复保持简短，不要写长文。"),
    message("m3", "user", "TODO: 后续补上 recall_history 的单元测试。"),
    message("m4", "assistant", "已完成初步实现。")
  ];
  appendLongChatFacts(memory, messages, 100);
  assert.equal(memory.facts.length, 3);
  assert.ok(memory.facts.some((fact) => fact.kind === "decision" && /SQLite/.test(fact.text)));
  assert.ok(memory.facts.some((fact) => fact.kind === "preference" && /简短/.test(fact.text)));
  assert.ok(memory.facts.some((fact) => fact.kind === "todo" && /recall_history/.test(fact.text)));
  assert.equal(extractLongChatFacts(messages).length, 3);

  const context = assembleLongChatContext({
    memory,
    archivedMessages: messages,
    query: "SQLite 队列",
    maxChars: 1200
  });
  assert.ok(context.length <= 1200);
  assert.match(context, /Pinned facts/);
  assert.match(context, /SQLite/);
});

test("Long Chat working set prioritizes preferences/decisions over newer TODO noise", () => {
  const memory = createEmptyLongChatMemory("chat-pref-priority");
  appendLongChatFacts(
    memory,
    [message("m0", "user", "重要偏好：所有项目严禁使用 force push。", 1)],
    1
  );
  for (let index = 1; index <= 30; index += 1) {
    appendLongChatFacts(
      memory,
      [message(`t${index}`, "user", `TODO: 任务 ${index} 后续补齐测试说明 ${"x".repeat(120)}`, 1000 + index)],
      1000 + index
    );
  }
  const context = assembleLongChatContext({ memory, archivedMessages: [], query: "hello" });
  assert.match(context, /force push/);
  assert.equal(
    buildLongChatRetrievalContext({ memory, archivedMessages: [], query: "force push" }),
    undefined
  );
});

test("Long Chat auto-retrieval enforces rarity gate, entity pass, AND fallback, and CJK recall cue stripping", () => {
  const memory = createEmptyLongChatMemory("chat-recall-aligned");
  const archived = [
    message("m-entity", "assistant", "已修复 TMS-81510 订单导出超时问题。", 10_000),
    message("m-and", "user", "关于 sqlite 和 migration 的最终迁移脚本放在 db/migrate.sql。", 20_000),
    message("m-cjk", "assistant", "数据库连接池上限设为 32，避免连接耗尽。", 30_000),
    ...Array.from({ length: 12 }, (_, index) =>
      message(`common-a-${index}`, "assistant", `例行检查 sqlite 状态正常 ${index}`, 40_000 + index)
    ),
    ...Array.from({ length: 12 }, (_, index) =>
      message(`common-b-${index}`, "assistant", `准备下一轮 migration 验证 ${index}`, 60_000 + index)
    ),
    ...Array.from({ length: 12 }, (_, index) =>
      message(`noise-${index}`, "assistant", `处理常规 filler update 请求 ${index}`, 80_000 + index)
    )
  ];

  // High-DF noise must be suppressed by the rarity gate (zero unnecessary injection).
  assert.equal(
    buildLongChatRetrievalContext({ memory, archivedMessages: archived, query: "filler update" }),
    undefined
  );

  // Dotted JS method call (arr.map) is ignored while strong entity (TMS-81510) passes.
  const entityHit = buildLongChatRetrievalContext({
    memory,
    archivedMessages: archived,
    query: "check arr.map for TMS-81510"
  });
  assert.ok(entityHit);
  assert.match(entityHit, /TMS-81510/);

  // Multi-term AND fallback finds the unique intersection of two high-DF terms.
  const andHit = buildLongChatRetrievalContext({
    memory,
    archivedMessages: archived,
    query: "sqlite migration"
  });
  assert.ok(andHit);
  assert.match(andHit, /db\/migrate\.sql/);

  // Chinese recall cue stripping + compound segmentation finds rare CJK technical term.
  const cjkHit = buildLongChatRetrievalContext({
    memory,
    archivedMessages: archived,
    query: "之前聊过的数据库连接池怎么配的"
  });
  assert.ok(cjkHit);
  assert.match(cjkHit, /连接池上限设为 32/);
});

test("Long Chat working set preserves multi-stage pipeline tail in the latest 2 messages", () => {
  const memory = createEmptyLongChatMemory("chat-pipeline");
  const pipelinePrompt =
    "Please run a four-stage workflow in agent-resume-panel: " +
    "Step 1 ask @claude to draft a full implementation plan and write it to the plan file; " +
    "Step 2 ask @codex to implement the changes and run all unit tests; " +
    "Step 3 ask @omp to review the diff and check edge cases; " +
    "Step 4 send the review back to @codex for counter-review and final fixes_TAIL_MARKER.";
  assert.ok(pipelinePrompt.length > 250 && pipelinePrompt.length < 500);
  const context = assembleLongChatContext({
    memory,
    archivedMessages: [message("m1", "user", pipelinePrompt, 1_000)],
    query: "continue"
  });
  assert.match(context, /TAIL_MARKER/);
});

test("Long Chat retrieval finds older matching messages and facts", () => {
  const memory = createEmptyLongChatMemory("chat-retrieval");
  appendLongChatFacts(memory, [message("m1", "user", "决定使用 SQLite 作为调度队列。")], 100);
  const archived = [
    message("m2", "assistant", "迁移方案里保留了 legacy token 列。"),
    ...Array.from({ length: 20 }, (_, index) =>
      message(`f${index}`, index % 2 === 0 ? "user" : "assistant", `unrelated filler ${index}`)
    )
  ];
  const retrieval = buildLongChatRetrievalContext({
    memory,
    archivedMessages: archived,
    query: "SQLite legacy token 迁移",
    maxChars: 800
  });
  assert.ok(retrieval);
  assert.ok(retrieval.length <= 800);
  assert.match(retrieval, /auto-retrieval/);
  assert.match(retrieval, /SQLite/);
  assert.match(retrieval, /legacy token/);
});

test("Long Chat memory cadence triggers by message count or chars", () => {
  assert.equal(shouldUpdateLongChatMemory([]), false);
  assert.equal(shouldUpdateLongChatMemory([message("m1", "user", "short")]), false);
  assert.equal(
    shouldUpdateLongChatMemory(Array.from({ length: 20 }, (_, index) => message(`m${index}`, "user", "x"))),
    true
  );
  assert.equal(
    shouldUpdateLongChatMemory([message("m1", "user", "x".repeat(8_000))]),
    true
  );
  const memory = createEmptyLongChatMemory("chat-pending");
  const messages = [message("m1", "user", "one"), message("m2", "assistant", "two")];
  appendLongChatFacts(memory, messages, 100);
  memory.lastSummarizedMessageId = "m1";
  assert.deepEqual(
    selectUnsummarizedLongChatMessages(memory, messages).map((entry) => entry.id),
    ["m2"]
  );
});

test("Long Chat summarizer keeps user requests and drops oldest assistant lines when bounded", () => {
  const messages = [
    message("m1", "user", "first request"),
    message("m2", "assistant", "a".repeat(400)),
    message("m3", "user", "second request"),
    message("m4", "assistant", "b".repeat(400))
  ];
  const summary = summarizeLongChatMessages(messages, 250);
  assert.match(summary, /first request/);
  assert.match(summary, /second request/);
  assert.ok(summary.length <= 250);
});

test("shouldCompactLongChat triggers on fixed 48k token budget or char limit, not window ratio", () => {
  assert.equal(LONG_CHAT_SESSION_TOKEN_BUDGET, 48_000);
  assert.equal(shouldCompactLongChat({ sessionCharCount: 0 }), false);
  assert.equal(shouldCompactLongChat({ sessionCharCount: LONG_CHAT_SESSION_CHAR_LIMIT - 1 }), false);
  assert.equal(shouldCompactLongChat({ sessionCharCount: LONG_CHAT_SESSION_CHAR_LIMIT }), true);
  assert.equal(
    shouldCompactLongChat({ sessionCharCount: 0, usageGrowthTokens: LONG_CHAT_SESSION_USAGE_GROWTH_LIMIT - 1 }),
    false
  );
  assert.equal(
    shouldCompactLongChat({ sessionCharCount: 0, usageGrowthTokens: LONG_CHAT_SESSION_USAGE_GROWTH_LIMIT }),
    true
  );
  assert.equal(isLongChatCompactSkipped("Nothing to compact (session too small)"), true);
  assert.equal(isLongChatCompactSkipped("Compacted from 52,000 to 6,400 tokens"), false);
  assert.equal(isLongChatCompactError("Unknown command: /compact"), true);
  assert.equal(isLongChatCompactError("Error: provider timeout"), true);
  assert.equal(isLongChatCompactError("Compacted from 52,000 to 6,400 tokens"), false);
});

test("Long Chat host runs in-place /compact on a single omp session without creating new sessions", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-long-chat-"));
  const promptLogPath = path.join(tmp, "prompts.jsonl");
  const agentPath = path.join(tmp, "fake-agent.mjs");
  await fs.writeFile(
    agentPath,
    `
import * as fs from "node:fs";
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let sessionCounter = 0;
let compactCalls = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    sessionCounter += 1;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-" + sessionCounter } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const blocks = msg.params.prompt ?? [];
    fs.appendFileSync(${JSON.stringify(promptLogPath)}, JSON.stringify({ sessionId, blocks }) + "\\n");
    const userText = blocks[blocks.length - 1]?.text ?? "";
    if (userText.startsWith("/compact")) {
      compactCalls += 1;
      if (compactCalls === 3) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Nothing to compact (session too small)" } } }
        });
      } else {
        const compactedUsed = compactCalls === 1 ? 4_000 : 2_000;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "usage_update", used: compactedUsed, size: 1_000_000 } }
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Compacted from 50,000 to " + compactedUsed.toLocaleString("en-US") + " tokens" } } }
        });
      }
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    const used = userText.includes("HIGH_USAGE") ? 50_000 : compactCalls > 0 ? 6_000 : 100;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "usage_update", used, size: 1_000_000 } }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLY:" + userText.slice(0, 40) } } }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }
});
`,
    "utf8"
  );

  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "long-chat-1",
    provider: "omp",
    projectPath: tmp,
    recordSource: "long-chat",
    launchConfig: { command: process.execPath, args: [agentPath] }
  });

  try {
    await host.prepare();
    await host.connectAgent();
    assert.equal(host.getRecord().acpSessionId, "sess-1");

    assert.equal(await host.sendMessage("remember alpha project uses sqlite"), true);
    assert.equal(host.getRecord().acpSessionId, "sess-1");

    assert.equal(await host.sendMessage("HIGH_USAGE continue the alpha migration"), true);
    // In-place /compact keeps the exact same native omp sessionId.
    assert.equal(host.getRecord().acpSessionId, "sess-1");

    const memory = await loadLongChatMemory(tmp, "long-chat-1");
    assert.equal(memory.compactCount, 1);
    assert.equal(memory.sessionUsageBaseline, 4_000);
    assert.equal(memory.summaryNodes.length, 1);
    assert.match(memory.summaryNodes[0].text, /remember alpha project uses sqlite/);
    assert.ok(memory.facts.some((fact) => /sqlite/i.test(fact.text)));
    assert.ok((await fs.readFile(longChatMemoryPath(tmp, "long-chat-1"), "utf8")).includes("compactCount"));
    assert.ok((await fs.readFile(longChatMemoryMarkdownPath(tmp, "long-chat-1"), "utf8")).includes("Compactions: 1"));

    const thread = await loadAcpMessages(tmp, "long-chat-1");
    assert.ok(
      thread.some(
        (entry) =>
          entry.role === "system" &&
          /Long Chat context compacted \(#1\): Compacted from 50,000 to 4,000 tokens/.test(entry.text)
      )
    );
    // `/compact` output must NOT leak into assistant replies.
    assert.equal(
      thread.some((entry) => entry.role === "assistant" && /Compacted from/.test(entry.text)),
      false
    );

    assert.equal(await host.sendMessage("what did we decide about sqlite?"), true);
    const prompts = (await fs.readFile(promptLogPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    // 1: user1, 2: user2 (HIGH_USAGE), 3: auto /compact, 4: user3 (with auto-retrieval, no redundant primer)
    assert.equal(prompts.length, 4);
    assert.equal(prompts[2].sessionId, "sess-1");
    assert.match(prompts[2].blocks[0].text, /^\/compact /);
    assert.equal(prompts[3].sessionId, "sess-1");
    assert.ok(prompts[3].blocks.some((block) => /Long Chat auto-retrieval/.test(block.text ?? "")));
    assert.equal(
      prompts[3].blocks.some((block) => /Long Chat continuity/.test(block.text ?? "")),
      false
    );

    assert.equal(await host.compactLongChat(), true);
    assert.equal(host.getRecord().acpSessionId, "sess-1");
    const memoryAfterManual = await loadLongChatMemory(tmp, "long-chat-1");
    assert.equal(memoryAfterManual.compactCount, 2);

    // Third /compact returns "Nothing to compact (session too small)" and rejects cleanly without bumping count.
    await assert.rejects(() => host.compactLongChat(), /Nothing to compact/i);
    const memoryAfterSkipped = await loadLongChatMemory(tmp, "long-chat-1");
    assert.equal(memoryAfterSkipped.compactCount, 2);
  } finally {
    host.dispose();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Long Chat compaction rejects error replies, bad stopReason, or non-decreasing usage without resetting budget", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-long-chat-err-"));
  const agentPath = path.join(tmp, "fake-agent.mjs");
  await fs.writeFile(
    agentPath,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let compactCall = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-err-1" } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const blocks = msg.params.prompt ?? [];
    const userText = blocks[blocks.length - 1]?.text ?? "";
    if (userText.startsWith("/compact")) {
      compactCall += 1;
      if (compactCall === 1) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Unknown command: /compact" } } }
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }
      if (compactCall === 2) {
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "refusal" } });
        return;
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "usage_update", used: 10_000, size: 1_000_000 } }
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } } }
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "usage_update", used: 10_000, size: 1_000_000 } }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } } }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    "utf8"
  );

  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "long-chat-err",
    provider: "omp",
    projectPath: tmp,
    recordSource: "long-chat",
    launchConfig: { command: process.execPath, args: [agentPath] }
  });

  try {
    await host.prepare();
    await host.connectAgent();
    assert.equal(await host.sendMessage("remember beta project uses postgres"), true);

    await assert.rejects(() => host.compactLongChat(), /Unknown command/i);
    await assert.rejects(() => host.compactLongChat(), /refusal/i);
    // A compact that completed without lowering reported usage is not fatal: it counts and the notice carries the detail.
    assert.equal(await host.compactLongChat(), true);

    const memory = await loadLongChatMemory(tmp, "long-chat-err");
    assert.equal(memory.compactCount, 1);
    const notice = host.getSnapshot().messages.at(-1);
    assert.equal(notice.role, "system");
    assert.match(notice.text, /^Long Chat context compacted \(#1\): reported token usage did not drop \(10000 -> 10000\)/);
  } finally {
    host.dispose();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("cancelling manual /compact then immediately starting a new turn does not clobber the new turn's isRunning", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "arp-long-chat-cancel-"));
  const agentPath = path.join(tmp, "fake-agent.mjs");
  await fs.writeFile(
    agentPath,
    `
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let pendingCompactId = null;
let pendingCompactSessionId = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: msg.params.protocolVersion, agentCapabilities: {} } });
    return;
  }
  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-cancel-1" } });
    return;
  }
  if (msg.method === "session/cancel") {
    if (pendingCompactId !== null) {
      const id = pendingCompactId;
      pendingCompactId = null;
      // Delay compact settlement slightly so the next user turn starts before old compact unwinds.
      setTimeout(() => {
        send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
      }, 120);
    }
    return;
  }
  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const blocks = msg.params.prompt ?? [];
    const userText = blocks[blocks.length - 1]?.text ?? "";
    if (userText.startsWith("/compact")) {
      pendingCompactId = msg.id;
      pendingCompactSessionId = sessionId;
      return;
    }
    if (userText.includes("SLOW_TURN")) {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SLOW_OK" } } }
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 300);
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } } }
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`,
    "utf8"
  );

  const host = new AcpSessionHost({
    panelHome: tmp,
    chatId: "long-chat-cancel",
    provider: "omp",
    projectPath: tmp,
    recordSource: "long-chat",
    launchConfig: { command: process.execPath, args: [agentPath] }
  });

  try {
    await host.prepare();
    await host.connectAgent();
    assert.equal(await host.sendMessage("seed history"), true);

    const compactPromise = host.compactLongChat();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await host.cancel();

    // Immediately launch a new turn while the cancelled compact is still unwinding.
    const submitted = host.submitMessage("SLOW_TURN");
    assert.equal(submitted.accepted, true);
    assert.equal(await compactPromise, false);

    // Wait past the old compact's 120ms unwind; the active new turn MUST still hold isRunning=true
    // and reject overlapping manual compaction.
    await new Promise((resolve) => setTimeout(resolve, 160));
    assert.equal(host.getSnapshot().isRunning, true);
    assert.equal(await host.compactLongChat(), false);

    await submitted.done;
    assert.equal(host.getSnapshot().isRunning, false);
    const thread = await loadAcpMessages(tmp, "long-chat-cancel");
    assert.ok(thread.some((entry) => entry.role === "assistant" && entry.text === "SLOW_OK"));
  } finally {
    host.dispose();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
