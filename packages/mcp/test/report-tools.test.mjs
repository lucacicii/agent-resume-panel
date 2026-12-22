import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  catalogDbPath,
  ensureExtensionCatalogSchema,
  legacyDesktopDbPath,
  reconcileProjectsFromSessions,
  runSqlite,
  searchIndexDbPath,
  upsertReportEntry
} from "@agent-resume/core";
import { createAgentResumeMcpServer } from "../dist/index.js";

function parseToolJson(result) {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

async function startChatStub(content) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push({
        url: req.url,
        method: req.method,
        auth: req.headers["authori" + "zation"],
        body: body ? JSON.parse(body) : undefined
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content } }]
        })
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test("MCP report tools list, read, and generate stored reports", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-mcp-reports-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const dbPath = catalogDbPath(panelHome);
  const idxPath = searchIndexDbPath(panelHome);
  const chat = await startChatStub("# Daily Report\n\n- Shipped report MCP tools.");

  try {
    await ensureExtensionCatalogSchema(dbPath);
    const projectDir = path.join(tmpRoot, "demo-project");
    await fs.mkdir(projectDir, { recursive: true });
    const periodKey = "2026-12-22";
    const updatedAtMs = new Date(2026, 11, 22, 12, 0, 0).getTime();
    const projectSql = projectDir.replaceAll("'", "''");
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (
         provider, agent_session_id, title, project_path, updated_at_ms,
         archived, message_count, model, branch, source, hidden,
         session_summary, session_summary_language, native_project_path
       ) VALUES (
         'codex', 'sess-report', 'Report Tooling Session', '${projectSql}', ${updatedAtMs},
         0, 2, 'gpt-5', 'main', 'cli', 0,
         'Implemented report listing and generation over MCP.', 'English', '${projectSql}'
       );`
    );
    await reconcileProjectsFromSessions(dbPath);

    await fs.mkdir(panelHome, { recursive: true });
    await fs.writeFile(
      path.join(panelHome, "settings.json"),
      JSON.stringify({
        llm: {
          baseUrl: chat.baseUrl,
          model: "test-model",
          apiKey: "test-key",
          outputLanguage: "English"
        }
      }),
      "utf8"
    );

    const server = createAgentResumeMcpServer({
      panelHome,
      catalogDbPath: dbPath,
      searchIndexDbPath: idxPath,
      pluginSettings: {
        homes: {},
        configuredHomes: {},
        options: {}
      }
    });
    const client = new Client({ name: "report-test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const empty = parseToolJson(await client.callTool({ name: "list_reports", arguments: {} }));
      assert.equal(empty.total, 0);
      assert.deepEqual(empty.reports, []);

      const generated = parseToolJson(
        await client.callTool({
          name: "generate_report",
          arguments: {
            type: "day",
            key: periodKey,
            format: { preset: "concise" }
          }
        })
      );
      assert.equal(generated.report.id, `daily:${periodKey}`);
      assert.equal(generated.report.level, "daily");
      assert.equal(generated.report.title, `Daily Report (${periodKey})`);
      assert.match(generated.report.content, /Shipped report MCP tools/);

      assert.equal(chat.requests.length, 1);
      assert.equal(chat.requests[0].url, "/v1/chat/completions");
      assert.equal(chat.requests[0].auth, "Bearer test-key");
      assert.equal(chat.requests[0].body.model, "test-model");
      const userMessage = chat.requests[0].body.messages.find((m) => m.role === "user");
      assert.match(userMessage.content, /Report Tooling Session/);
      assert.match(userMessage.content, /Implemented report listing and generation over MCP/);
      const systemMessage = chat.requests[0].body.messages.find((m) => m.role === "system");
      assert.match(systemMessage.content, /compact standup-style/);

      const listed = parseToolJson(
        await client.callTool({ name: "list_reports", arguments: { type: "day", key: periodKey } })
      );
      assert.equal(listed.total, 1);
      assert.equal(listed.reports[0].id, `daily:${periodKey}`);
      assert.equal(listed.reports[0].content, undefined);
      assert.ok(listed.reports[0].contentLength > 0);

      const listedWithContent = parseToolJson(
        await client.callTool({
          name: "list_reports",
          arguments: { type: "day", key: periodKey, includeContent: true }
        })
      );
      assert.match(listedWithContent.reports[0].content, /Shipped report MCP tools/);

      const byId = parseToolJson(
        await client.callTool({ name: "get_report", arguments: { id: `daily:${periodKey}` } })
      );
      assert.equal(byId.report.content, generated.report.content);

      const byPeriod = parseToolJson(
        await client.callTool({ name: "get_report", arguments: { type: "day", key: periodKey } })
      );
      assert.equal(byPeriod.report.id, `daily:${periodKey}`);

      const invalidPeriod = await client.callTool({
        name: "get_report",
        arguments: { type: "day", key: "not-a-date" }
      });
      assert.equal(invalidPeriod.isError, true);

      const missing = await client.callTool({
        name: "get_report",
        arguments: { type: "week", key: "2026-W52" }
      });
      assert.equal(missing.isError, true);

      const invalidGenerate = await client.callTool({
        name: "generate_report",
        arguments: { type: "month", key: "2026-13" }
      });
      assert.equal(invalidGenerate.isError, true);
      assert.equal(chat.requests.length, 1);

      const legacyKey = "2026-12-21";
      const legacyDb = legacyDesktopDbPath(panelHome);
      await ensureExtensionCatalogSchema(legacyDb);
      await upsertReportEntry(legacyDb, {
        id: `daily:${legacyKey}`,
        level: "daily",
        periodStartMs: new Date(2026, 11, 21).getTime(),
        periodEndMs: new Date(2026, 11, 22).getTime(),
        title: `Daily Report (${legacyKey})`,
        content: "Legacy stored report.",
        createdAtMs: Date.now()
      });
      const legacyListed = parseToolJson(
        await client.callTool({ name: "list_reports", arguments: { type: "day", key: legacyKey } })
      );
      assert.equal(legacyListed.total, 1);
      assert.equal(legacyListed.reports[0].id, `daily:${legacyKey}`);
      assert.match(legacyListed.reports[0].title, /2026-12-21/);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  } finally {
    await chat.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("MCP generate_report reports missing LLM configuration", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-mcp-reports-nollm-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const dbPath = catalogDbPath(panelHome);
  const idxPath = searchIndexDbPath(panelHome);
  const previousKey = process.env.AGENT_RESUME_LLM_API_KEY;
  delete process.env.AGENT_RESUME_LLM_API_KEY;
  try {
    await ensureExtensionCatalogSchema(dbPath);
    const server = createAgentResumeMcpServer({
      panelHome,
      catalogDbPath: dbPath,
      searchIndexDbPath: idxPath,
      pluginSettings: { homes: {}, configuredHomes: {}, options: {} }
    });
    const client = new Client({ name: "report-nollm-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({
        name: "generate_report",
        arguments: { type: "day", key: "2026-12-22" }
      });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /LLM is not configured/);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  } finally {
    if (previousKey === undefined) {
      delete process.env.AGENT_RESUME_LLM_API_KEY;
    } else {
      process.env.AGENT_RESUME_LLM_API_KEY = previousKey;
    }
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
