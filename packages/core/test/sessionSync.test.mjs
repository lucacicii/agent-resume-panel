import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  catalogDbPath,
  loadAllAgentSessions,
  moveSessionToProjectInCatalog,
  providerRegistry,
  resolvePanelHome,
  resolvePluginSettings,
  runSqliteJson,
  syncAgentSessions
} from "../dist/index.js";

function buildSyncOptions(settings, overrides = {}) {
  const homes = settings.agentHomes || {};
  const panelHome = resolvePanelHome(settings.panelHome);
  const sync = settings.sessionSync || {};
  return {
    dbPath: catalogDbPath(panelHome),
    panelHome,
    pluginSettings: resolvePluginSettings(providerRegistry, (key) =>
      sync[key] !== undefined ? sync[key] : homes[key]
    ),
    stalePolicy: sync.stalePolicy || "off",
    ...overrides
  };
}

async function listVisibleSessions(dbPath, limit = 100) {
  const rows = await runSqliteJson(
    dbPath,
    `SELECT provider, agent_session_id, COALESCE(NULLIF(TRIM(user_title), ''), title) AS display_title,
            project_path, native_project_path, session_summary
     FROM sessions WHERE hidden = 0 ORDER BY updated_at_ms DESC LIMIT ${limit};`
  );
  return rows.map((row) => ({
    provider: row.provider,
    id: row.agent_session_id,
    title: row.display_title,
    projectPath: row.project_path,
    nativeProjectPath: row.native_project_path || undefined,
    projectOverridden: Boolean(row.native_project_path && row.native_project_path !== row.project_path),
    sessionSummary: row.session_summary || undefined
  }));
}

function sqlite(dbPath, sql) {
  execFileSync("sqlite3", [dbPath, sql]);
}

async function jsonl(file, rows) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
}

test("fresh install with default agent homes does not warn about missing directories", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-fresh-"));
  const settings = {
    panelHome: path.join(root, "panel"),
    llm: { baseUrl: "http://localhost", model: "test" },
    embedding: { model: "test" },
    agentHomes: {
      codexHome: "~/.codex",
      claudeHome: "~/.claude",
      antigravityHome: "~/.gemini",
      grokHome: "~/.grok",
      opencodeHome: "~/.local/share/opencode",
      piHome: "~/.pi/agent"
    }
  };
  const result = await loadAllAgentSessions(buildSyncOptions(settings));
  assert.equal(result.warnings.length, 0);
  assert.equal(result.providers.every((provider) => provider.status === "ok"), true);
});

test("explicit missing agent home still warns", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-explicit-"));
  const missing = path.join(root, "missing-claude");
  const settings = {
    panelHome: path.join(root, "panel"),
    llm: { baseUrl: "http://localhost", model: "test" },
    embedding: { model: "test" },
    agentHomes: {
      claudeHome: missing
    }
  };
  const result = await loadAllAgentSessions(buildSyncOptions(settings));
  assert.ok(result.warnings.some((warning) => warning.includes("Claude data directory not found")));
});

test("syncs ten providers, preserves local enhancements, and isolates provider failures", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-sync-"));
  const homes = {
    codexHome: path.join(root, "codex"),
    claudeHome: path.join(root, "claude"),
    antigravityHome: path.join(root, "agy"),
    grokHome: path.join(root, "grok"),
    opencodeHome: path.join(root, "opencode"),
    piHome: path.join(root, "pi"),
    primeHome: path.join(root, "prime"),
    ompHome: path.join(root, "omp"),
    cursorHome: path.join(root, "cursor"),
    cursorIdeUserDataHome: path.join(root, "cursor-ide-user"),
    almaHome: path.join(root, "alma")
  };
  await Promise.all(Object.values(homes).map((dir) => mkdir(dir, { recursive: true })));

  const codexDb = path.join(homes.codexHome, "state_1.sqlite");
  sqlite(codexDb, "CREATE TABLE threads(id TEXT,title TEXT,cwd TEXT,updated_at_ms INTEGER,updated_at INTEGER,model TEXT,git_branch TEXT,archived INTEGER,source TEXT,preview TEXT,first_user_message TEXT); INSERT INTO threads VALUES('codex-1','Codex native','/tmp/codex',1000,NULL,'gpt','main',0,NULL,NULL,NULL);");
  await jsonl(path.join(homes.codexHome, "sessions", "rollout-codex-1.jsonl"), [{ type: "message" }]);
  await jsonl(path.join(homes.claudeHome, "projects", "-tmp-claude", "claude-1.jsonl"), [
    { type: "user", sessionId: "claude-1", cwd: "/tmp/claude", timestamp: "2026-01-01T00:00:02Z", message: { content: "/new" } },
    { type: "ai-title", sessionId: "claude-1", aiTitle: "Claude AI title", timestamp: "2026-01-01T00:00:03Z" }
  ]);
  await jsonl(path.join(homes.antigravityHome, "history.jsonl"), [
    { conversationId: "agy-1", display: "/settings", workspace: "/tmp/agy", timestamp: 3000 }
  ]);
  await mkdir(path.join(homes.antigravityHome, "annotations"), { recursive: true });
  await writeFile(
    path.join(homes.antigravityHome, "annotations", "agy-1.pbtxt"),
    'title:"Agy title"  last_user_view_time:{seconds:1798443038 nanos:0}\n'
  );
  const grokDir = path.join(homes.grokHome, "sessions", "group", "grok-1");
  await mkdir(grokDir, { recursive: true });
  await writeFile(path.join(grokDir, "summary.json"), JSON.stringify({ info: { id: "grok-1", cwd: "/tmp/grok" }, generated_title: "Grok title", updated_at: "2026-01-01T00:00:04Z", num_chat_messages: 2 }));
  await jsonl(path.join(grokDir, "chat_history.jsonl"), [{ role: "user", content: "hello" }]);

  const opencodeDb = path.join(homes.opencodeHome, "opencode.db");
  sqlite(opencodeDb, "CREATE TABLE session(id TEXT,directory TEXT,title TEXT,time_updated INTEGER,time_archived INTEGER,model TEXT); INSERT INTO session VALUES('opencode-1','/tmp/opencode','OpenCode title',6000,NULL,NULL);");
  await jsonl(path.join(homes.piHome, "sessions", "pi-1.jsonl"), [
    { type: "session", id: "pi-1", cwd: "/tmp/pi", timestamp: "2026-01-01T00:00:07Z" },
    { type: "message", timestamp: "2026-01-01T00:00:08Z", message: { role: "user", content: "Pi title" } }
  ]);
  await jsonl(path.join(homes.primeHome, "sessions", "prime-1.jsonl"), [
    { type: "session", id: "prime-1", cwd: "/tmp/prime", timestamp: "2026-01-01T00:00:09Z" },
    { type: "message", timestamp: "2026-01-01T00:00:10Z", message: { role: "user", content: "Prime title" } }
  ]);
  await jsonl(path.join(homes.ompHome, "sessions", "-tmp-omp", "omp-1.jsonl"), [
    { type: "title", v: 1, title: "OMP title", updatedAt: "2026-01-01T00:00:11Z", pad: "   " },
    { type: "session", version: 3, id: "omp-1", cwd: "/tmp/omp", timestamp: "2026-01-01T00:00:10Z" },
    { type: "model_change", id: "mc1", timestamp: "2026-01-01T00:00:10Z", model: "magpie/step-5" },
    { type: "message", timestamp: "2026-01-01T00:00:11Z", message: { role: "user", content: [{ type: "text", text: "OMP first prompt" }] } }
  ]);
  await jsonl(path.join(homes.ompHome, "sessions", "-tmp-omp", "omp-1", "subagent.jsonl"), [
    { type: "session", version: 3, id: "omp-sub-1", cwd: "/tmp/omp", parentSession: "/tmp/omp/omp-1.jsonl", timestamp: "2026-01-01T00:00:12Z" },
    { type: "message", timestamp: "2026-01-01T00:00:12Z", message: { role: "user", content: [{ type: "text", text: "Subagent task" }] } }
  ]);
  await mkdir(path.join(homes.cursorHome, "chats", "workspace-a", "cursor-1"), { recursive: true });
  await writeFile(
    path.join(homes.cursorHome, "chats", "workspace-a", "cursor-1", "meta.json"),
    JSON.stringify({ schemaVersion: 1, title: "Cursor CLI title", cwd: "/tmp/cursor", createdAtMs: 7000, updatedAtMs: 8000, hasConversation: true })
  );
  await jsonl(path.join(homes.cursorHome, "projects", "project-a", "agent-transcripts", "cursor-1", "cursor-1.jsonl"), [
    { role: "user", message: { content: [{ type: "text", text: "Cursor prompt" }] } },
    { role: "assistant", message: { content: [{ type: "text", text: "Cursor answer" }] } }
  ]);
  const cursorIdeDb = path.join(homes.cursorIdeUserDataHome, "globalStorage", "state.vscdb");
  await mkdir(path.dirname(cursorIdeDb), { recursive: true });
  sqlite(cursorIdeDb, `CREATE TABLE composerHeaders(composerId TEXT,workspaceId TEXT,createdAt INTEGER,lastUpdatedAt INTEGER,isArchived INTEGER,isSubagent INTEGER,recency INTEGER,checkpointAt INTEGER,value TEXT);
    INSERT INTO composerHeaders VALUES('cursor-ide-1','workspace-a',9000,10000,0,0,10000,NULL,'{"name":"Cursor IDE title","subtitle":"Cursor IDE subtitle"}');`);
  await mkdir(path.join(homes.cursorIdeUserDataHome, "workspaceStorage", "workspace-a"), { recursive: true });
  await writeFile(path.join(homes.cursorIdeUserDataHome, "workspaceStorage", "workspace-a", "workspace.json"), JSON.stringify({ folder: "file:///tmp/cursor-ide" }));

  const almaDb = path.join(homes.almaHome, "chat_threads.db");
  sqlite(almaDb, `CREATE TABLE workspaces(id TEXT PRIMARY KEY,path TEXT NOT NULL,name TEXT NOT NULL,is_temporary INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE chat_threads(id TEXT PRIMARY KEY,title TEXT NOT NULL,model TEXT,is_incognito INTEGER DEFAULT 0,workspace_id TEXT,parent_thread_id TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE chat_messages(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,message TEXT NOT NULL,timestamp TEXT NOT NULL,created_at TEXT NOT NULL);
    INSERT INTO workspaces VALUES('ws-1','/tmp/alma','alma',0);
    INSERT INTO chat_threads VALUES('alma-1','Alma title','magpie:test',0,'ws-1',NULL,'2026-01-01T00:00:13Z','2026-01-01T00:00:14Z');
    INSERT INTO chat_messages VALUES('m-1','alma-1','{"role":"user","parts":[{"type":"text","text":"Alma prompt"}]}','2026-01-01T00:00:14Z','2026-01-01T00:00:14Z');`);

  const settings = {
    panelHome: path.join(root, "panel"),
    llm: { baseUrl: "http://localhost", model: "test" },
    embedding: { model: "test" },
    agentHomes: homes,
    sessionSync: { stalePolicy: "off" }
  };
  const options = buildSyncOptions(settings);
  const firstPromise = syncAgentSessions(options);
  assert.equal(syncAgentSessions(options), firstPromise, "concurrent calls share one task");
  const first = await firstPromise;
  assert.equal(first.providers.filter((provider) => provider.status === "ok").length, 11);
  assert.deepEqual(new Set(first.sessions.map((item) => item.provider)), new Set(["codex", "claude", "agy", "grok", "opencode", "pi", "prime", "omp", "cursor", "cursor-ide", "alma"]));
  const alma = first.sessions.find((item) => item.provider === "alma");
  assert.equal(alma?.title, "Alma title");
  assert.equal(alma?.projectPath, "/tmp/alma");
  assert.equal(alma?.model, "magpie:test");
  assert.equal(alma?.messageCount, 1);
  const cursor = first.sessions.find((item) => item.provider === "cursor");
  assert.equal(cursor?.title, "Cursor CLI title");
  assert.equal(cursor?.projectPath, "/tmp/cursor");
  const agy = first.sessions.find((item) => item.provider === "agy");
  assert.equal(agy?.title, "Agy title");
  assert.equal(agy?.projectPath, "/tmp/agy");
  const claude = first.sessions.find((item) => item.provider === "claude");
  assert.equal(claude?.title, "Claude AI title");
  assert.equal(claude?.projectPath, "/tmp/claude");
  const prime = first.sessions.find((item) => item.provider === "prime");
  assert.equal(prime?.title, "Prime title");
  assert.equal(prime?.projectPath, "/tmp/prime");
  const omp = first.sessions.find((item) => item.provider === "omp");
  assert.equal(omp?.title, "OMP title");
  assert.equal(omp?.projectPath, "/tmp/omp");
  assert.equal(omp?.model, "magpie/step-5");
  const cursorIde = first.sessions.find((item) => item.provider === "cursor-ide");
  assert.equal(cursorIde?.title, "Cursor IDE title");
  assert.equal(cursorIde?.projectPath, "/tmp/cursor-ide");
  assert.equal(cursorIde?.source, "cursor-ide-header");

  sqlite(options.dbPath, "UPDATE sessions SET user_title='Pinned title',session_summary='Keep summary',session_summary_language='English' WHERE provider='codex' AND agent_session_id='codex-1'; INSERT INTO session_gtd(provider,agent_session_id,status,updated_at_ms) VALUES('codex','codex-1','doing',1);");
  sqlite(codexDb, "UPDATE threads SET title='Codex native updated' WHERE id='codex-1';");
  await syncAgentSessions(options);
  const visible = await listVisibleSessions(options.dbPath, 100);
  const codex = visible.find((item) => item.provider === "codex");
  assert.equal(codex?.title, "Pinned title");
  assert.equal(codex?.sessionSummary, "Keep summary");
  const rows = await runSqliteJson(options.dbPath, "SELECT title,user_title,session_summary FROM sessions WHERE provider='codex' AND agent_session_id='codex-1';");
  assert.equal(rows[0].title, "Codex native updated");
  assert.equal(rows[0].user_title, "Pinned title");

  // Not yet moved: a native cwd change must still follow into project_path.
  sqlite(codexDb, "UPDATE threads SET cwd='/tmp/codex-new' WHERE id='codex-1';");
  await syncAgentSessions(options);
  const tracking = await runSqliteJson(options.dbPath, "SELECT project_path, native_project_path FROM sessions WHERE provider='codex' AND agent_session_id='codex-1';");
  assert.equal(tracking[0].project_path, "/tmp/codex-new");
  assert.equal(tracking[0].native_project_path, "/tmp/codex-new");
  sqlite(codexDb, "UPDATE threads SET cwd='/tmp/codex' WHERE id='codex-1';");
  await syncAgentSessions(options);

  sqlite(options.dbPath, "UPDATE sessions SET hidden=1 WHERE provider='codex' AND agent_session_id='codex-1';");
  await syncAgentSessions(options);
  assert.ok(!(await listVisibleSessions(options.dbPath, 100)).some((item) => item.id === "codex-1"));
  const hiddenRows = await runSqliteJson(options.dbPath, "SELECT hidden FROM sessions WHERE provider='codex' AND agent_session_id='codex-1';");
  assert.equal(hiddenRows[0].hidden, 1);

  sqlite(options.dbPath, "UPDATE sessions SET hidden=0 WHERE provider='codex' AND agent_session_id='codex-1';");
  const moved = await moveSessionToProjectInCatalog(options.dbPath, "codex", "codex-1", "/tmp/moved-project");
  assert.equal(moved.moved, true);
  assert.equal(moved.newPath, "/tmp/moved-project");
  await syncAgentSessions(options);
  const afterMove = await listVisibleSessions(options.dbPath, 100);
  const movedCodex = afterMove.find((item) => item.provider === "codex" && item.id === "codex-1");
  assert.equal(movedCodex?.projectPath, "/tmp/moved-project");
  const overrideRows = await runSqliteJson(options.dbPath, "SELECT project_path, native_project_path FROM sessions WHERE provider='codex' AND agent_session_id='codex-1';");
  assert.equal(overrideRows[0].project_path, "/tmp/moved-project");
  assert.equal(overrideRows[0].native_project_path, "/tmp/codex");
  assert.equal(movedCodex?.nativeProjectPath, "/tmp/codex");
  assert.equal(movedCodex?.projectOverridden, true);

  // User moves the session back to its native path: the value rule resets and
  // the session starts tracking the native path again.
  await moveSessionToProjectInCatalog(options.dbPath, "codex", "codex-1", "/tmp/codex");
  await syncAgentSessions(options);
  const resetRows = await runSqliteJson(options.dbPath, "SELECT project_path, native_project_path FROM sessions WHERE provider='codex' AND agent_session_id='codex-1';");
  assert.equal(resetRows[0].project_path, "/tmp/codex");
  assert.equal(resetRows[0].native_project_path, "/tmp/codex");

  await writeFile(opencodeDb, "not a sqlite database", "utf8");
  const failed = await syncAgentSessions(options);
  assert.equal(failed.providers.find((item) => item.provider === "opencode")?.status, "error");
  assert.ok((await listVisibleSessions(options.dbPath, 100)).some((item) => item.id === "opencode-1"), "failed provider keeps old catalog rows");
});

test("Claude project_path uses first transcript cwd, not later Bash cd drift", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-claude-cwd-"));
  const claudeHome = path.join(root, "claude");
  await mkdir(claudeHome, { recursive: true });
  // Claude keeps the jsonl under the start project folder even after shell cd.
  await jsonl(path.join(claudeHome, "projects", "-tmp-monorepo", "claude-drift.jsonl"), [
    {
      type: "user",
      sessionId: "claude-drift",
      cwd: "/tmp/monorepo",
      timestamp: "2026-01-01T00:00:01Z",
      message: { content: "start at monorepo root" }
    },
    {
      type: "assistant",
      sessionId: "claude-drift",
      cwd: "/tmp/monorepo",
      timestamp: "2026-01-01T00:00:02Z",
      message: { content: [{ type: "tool_use", name: "Bash", input: { command: "cd apps/extension && pnpm test" } }] }
    },
    {
      type: "user",
      sessionId: "claude-drift",
      cwd: "/tmp/monorepo/apps/extension",
      timestamp: "2026-01-01T00:00:03Z",
      message: { content: [{ type: "tool_result", content: "ok" }] }
    },
    {
      type: "assistant",
      sessionId: "claude-drift",
      cwd: "/tmp/monorepo/apps/extension",
      timestamp: "2026-01-01T00:00:04Z",
      message: { content: "done" }
    }
  ]);

  const settings = {
    panelHome: path.join(root, "panel"),
    llm: { baseUrl: "http://localhost", model: "test" },
    embedding: { model: "test" },
    agentHomes: { claudeHome },
    sessionSync: { stalePolicy: "off" }
  };
  const options = buildSyncOptions(settings);
  const result = await syncAgentSessions(options);
  const session = result.sessions.find((item) => item.id === "claude-drift");
  assert.equal(session?.projectPath, "/tmp/monorepo");
  const rows = await runSqliteJson(
    options.dbPath,
    "SELECT project_path FROM sessions WHERE provider='claude' AND agent_session_id='claude-drift';"
  );
  assert.equal(rows[0]?.project_path, "/tmp/monorepo");
});

test("keeps Codex ACP threads out of CLI sessions and removes existing catalog duplicates", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-codex-acp-"));
  const homes = {
    codexHome: path.join(root, "codex"),
    claudeHome: path.join(root, "claude"),
    antigravityHome: path.join(root, "agy"),
    grokHome: path.join(root, "grok"),
    opencodeHome: path.join(root, "opencode"),
    piHome: path.join(root, "pi"),
    primeHome: path.join(root, "prime"),
    ompHome: path.join(root, "omp"),
    cursorHome: path.join(root, "cursor"),
    cursorIdeUserDataHome: path.join(root, "cursor-ide-user"),
    almaHome: path.join(root, "alma")
  };
  await Promise.all(Object.values(homes).map((dir) => mkdir(dir, { recursive: true })));

  const knownAcpId = "11111111-1111-4111-8111-111111111111";
  const originatorAcpId = "22222222-2222-4222-8222-222222222222";
  const vscodeId = "33333333-3333-4333-8333-333333333333";
  const malformedId = "44444444-4444-4444-8444-444444444444";
  const codexDb = path.join(homes.codexHome, "state_1.sqlite");
  sqlite(codexDb, `
    CREATE TABLE threads(id TEXT,title TEXT,cwd TEXT,updated_at_ms INTEGER,updated_at INTEGER,model TEXT,git_branch TEXT,archived INTEGER,source TEXT,preview TEXT,first_user_message TEXT);
    INSERT INTO threads VALUES('${knownAcpId}','Known ACP','/tmp/acp',4000,NULL,'gpt',NULL,0,'unknown',NULL,NULL);
    INSERT INTO threads VALUES('${originatorAcpId}','Originator ACP','/tmp/acp',3000,NULL,'gpt',NULL,0,'vscode',NULL,NULL);
    INSERT INTO threads VALUES('${vscodeId}','VS Code','/tmp/vscode',2000,NULL,'gpt',NULL,0,'vscode',NULL,NULL);
    INSERT INTO threads VALUES('${malformedId}','Malformed rollout','/tmp/vscode',1000,NULL,'gpt',NULL,0,'vscode',NULL,NULL);
  `);
  await jsonl(path.join(homes.codexHome, "sessions", `rollout-${knownAcpId}.jsonl`), [
    { type: "session_meta", payload: { id: knownAcpId, originator: "codex_cli_rs", source: "unknown" } }
  ]);
  await jsonl(path.join(homes.codexHome, "sessions", `rollout-${originatorAcpId}.jsonl`), [
    { type: "session_meta", payload: { id: originatorAcpId, originator: "@agentclientprotocol/codex-acp", source: "vscode" } }
  ]);
  await jsonl(path.join(homes.codexHome, "sessions", `rollout-${vscodeId}.jsonl`), [
    { type: "session_meta", payload: { id: vscodeId, originator: "codex_vscode", source: "vscode" } }
  ]);
  await mkdir(path.join(homes.codexHome, "sessions"), { recursive: true });
  await writeFile(path.join(homes.codexHome, "sessions", `rollout-${malformedId}.jsonl`), "not-json\n", "utf8");

  const panelHome = path.join(root, "panel");
  await jsonl(path.join(panelHome, "acp", "sessions.jsonl"), [{
    id: "chat-1",
    title: "ACP chat",
    projectPath: "/tmp/acp",
    provider: "codex",
    acpSessionId: knownAcpId,
    createdAt: 1,
    updatedAt: 4,
    messageCount: 1
  }]);
  const settings = {
    panelHome,
    llm: { baseUrl: "http://localhost", model: "test" },
    embedding: { model: "test" },
    agentHomes: homes,
    sessionSync: { stalePolicy: "off" }
  };
  const options = buildSyncOptions(settings);
  const first = await syncAgentSessions(options);
  const codexIds = first.sessions.filter((item) => item.provider === "codex").map((item) => item.id);
  assert.deepEqual(new Set(codexIds), new Set([vscodeId, malformedId]));

  sqlite(options.dbPath, `
    INSERT INTO sessions(provider,agent_session_id,title,project_path,updated_at_ms,archived,hidden)
      VALUES('codex','${knownAcpId}','Duplicate known ACP','/tmp/acp',1,0,0);
    INSERT INTO sessions(provider,agent_session_id,title,project_path,updated_at_ms,archived,hidden)
      VALUES('codex','${originatorAcpId}','Duplicate originator ACP','/tmp/acp',1,0,0);
  `);
  await syncAgentSessions(options);

  const duplicateRows = await runSqliteJson(
    options.dbPath,
    `SELECT agent_session_id FROM sessions WHERE provider='codex' AND agent_session_id IN ('${knownAcpId}','${originatorAcpId}');`
  );
  assert.equal(duplicateRows.length, 0);
  const acpRows = await runSqliteJson(
    options.dbPath,
    "SELECT agent_session_id,acp_provider FROM sessions WHERE provider='chat' AND agent_session_id='chat-1';"
  );
  assert.deepEqual(acpRows, [{ agent_session_id: "chat-1", acp_provider: "codex" }]);
});

test("loadAllAgentSessions filters Alma incognito, subagent, and temporary workspace threads by option", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-alma-filter-"));
  const almaHome = path.join(root, "alma");
  await mkdir(almaHome, { recursive: true });
  const almaDb = path.join(almaHome, "chat_threads.db");
  sqlite(
    almaDb,
    `CREATE TABLE workspaces(id TEXT PRIMARY KEY,path TEXT NOT NULL,name TEXT NOT NULL,is_temporary INTEGER NOT NULL DEFAULT 0);
     CREATE TABLE chat_threads(id TEXT PRIMARY KEY,title TEXT NOT NULL,model TEXT,is_incognito INTEGER DEFAULT 0,workspace_id TEXT,parent_thread_id TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
     CREATE TABLE chat_messages(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,message TEXT NOT NULL,timestamp TEXT NOT NULL,created_at TEXT NOT NULL);
     INSERT INTO workspaces VALUES('ws-normal','/tmp/alma-normal','normal',0);
     INSERT INTO workspaces VALUES('ws-temp','/tmp/alma-temp','Temp Workspace',1);
     INSERT INTO chat_threads VALUES('a-normal','Normal thread','m1',0,'ws-normal',NULL,'2026-01-01T00:00:01Z','2026-01-01T00:00:05Z');
     INSERT INTO chat_threads VALUES('a-incog','Incognito thread','m1',1,'ws-normal',NULL,'2026-01-01T00:00:01Z','2026-01-01T00:00:04Z');
     INSERT INTO chat_threads VALUES('a-sub','Subagent thread','m1',0,'ws-normal','a-normal','2026-01-01T00:00:01Z','2026-01-01T00:00:03Z');
     INSERT INTO chat_threads VALUES('a-temp','Temp workspace thread','m1',0,'ws-temp',NULL,'2026-01-01T00:00:01Z','2026-01-01T00:00:02Z');`
  );

  const panelHome = path.join(root, "panel");
  const defaults = await loadAllAgentSessions(
    buildSyncOptions({ panelHome, agentHomes: { almaHome } })
  );
  assert.deepEqual(
    defaults.sessions.filter((s) => s.provider === "alma").map((s) => s.id),
    ["a-normal"]
  );

  const withAll = await loadAllAgentSessions(
    buildSyncOptions({
      panelHome,
      agentHomes: { almaHome },
      sessionSync: {
        showIncognitoAlma: true,
        showSubagentAlma: true,
        showTempWorkspaceAlma: true
      }
    })
  );
  assert.deepEqual(
    withAll.sessions.filter((s) => s.provider === "alma").map((s) => s.id),
    ["a-normal", "a-incog", "a-sub", "a-temp"]
  );
});

test("JSONL title and session_info metadata timestamps do not override session body updatedAt", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-jsonl-title-ts-"));
  const piHome = path.join(root, "pi");
  const ompHome = path.join(root, "omp");
  const bodyIso = "2026-01-02T03:04:05.000Z";
  const bodyMs = Date.parse(bodyIso);
  const laterRenameIso = "2026-11-26T18:00:00.000Z";

  await jsonl(path.join(piHome, "sessions", "pi-renamed.jsonl"), [
    { type: "session", id: "pi-renamed", cwd: "/tmp/pi", timestamp: "2026-01-02T03:00:00.000Z" },
    { type: "session_info", name: "Renamed Pi", timestamp: laterRenameIso },
    { type: "message", timestamp: bodyIso, message: { role: "user", content: "Pi body" } }
  ]);
  await jsonl(path.join(ompHome, "sessions", "omp-renamed.jsonl"), [
    { type: "title", v: 1, title: "Renamed OMP", updatedAt: laterRenameIso },
    { type: "session", version: 3, id: "omp-renamed", cwd: "/tmp/omp", timestamp: "2026-01-02T03:00:00.000Z" },
    { type: "message", timestamp: bodyIso, message: { role: "user", content: [{ type: "text", text: "OMP body" }] } }
  ]);

  const result = await loadAllAgentSessions(buildSyncOptions({
    panelHome: path.join(root, "panel"),
    agentHomes: { piHome, ompHome }
  }));

  const piSession = result.sessions.find((s) => s.provider === "pi" && s.id === "pi-renamed");
  const ompSession = result.sessions.find((s) => s.provider === "omp" && s.id === "omp-renamed");
  assert.equal(piSession?.updatedAt, bodyMs);
  assert.equal(piSession?.title, "Renamed Pi");
  assert.equal(ompSession?.updatedAt, bodyMs);
  assert.equal(ompSession?.title, "Renamed OMP");
});

function isolatedHomes(root, overrides = {}) {
  return {
    codexHome: path.join(root, "codex"),
    claudeHome: path.join(root, "claude"),
    antigravityHome: path.join(root, "agy"),
    grokHome: path.join(root, "grok"),
    opencodeHome: path.join(root, "opencode"),
    piHome: path.join(root, "pi"),
    primeHome: path.join(root, "prime"),
    ompHome: path.join(root, "omp"),
    cursorHome: path.join(root, "cursor"),
    cursorIdeUserDataHome: path.join(root, "cursor-ide-user"),
    almaHome: path.join(root, "alma"),
    ...overrides
  };
}

test("persists source_sig to skip unchanged rewrites and detects in-place edits even when mtime is preserved", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-sig-skip-"));
  const homes = isolatedHomes(root);
  const { claudeHome, ompHome, codexHome } = homes;
  await Promise.all([mkdir(claudeHome, { recursive: true }), mkdir(ompHome, { recursive: true }), mkdir(codexHome, { recursive: true })]);

  const claudeFile = path.join(claudeHome, "projects", "-tmp-demo", "claude-stable.jsonl");
  await jsonl(claudeFile, [
    { type: "user", sessionId: "claude-stable", cwd: "/tmp/demo", timestamp: "2026-01-01T00:00:01Z", message: { content: "Stable Claude" } }
  ]);
  const ompFile = path.join(ompHome, "sessions", "-tmp-demo", "omp-padded.jsonl");
  const oldTime = new Date("2026-01-01T00:00:02.000Z");
  await jsonl(ompFile, [
    { type: "title", v: 1, title: "OMP old", updatedAt: oldTime.toISOString(), pad: "          " },
    { type: "session", version: 3, id: "omp-padded", cwd: "/tmp/demo", timestamp: oldTime.toISOString() },
    { type: "message", timestamp: oldTime.toISOString(), message: { role: "user", content: [{ type: "text", text: "Hello" }] } }
  ]);
  await utimes(ompFile, oldTime, oldTime);

  const codexDb = path.join(codexHome, "state_1.sqlite");
  sqlite(codexDb, "CREATE TABLE threads(id TEXT,title TEXT,cwd TEXT,updated_at_ms INTEGER,updated_at INTEGER,model TEXT,git_branch TEXT,archived INTEGER,source TEXT,preview TEXT,first_user_message TEXT); INSERT INTO threads VALUES('codex-stable','Codex stable','/tmp/demo',5000,NULL,'gpt','main',0,NULL,NULL,NULL);");

  const options = buildSyncOptions({
    panelHome: path.join(root, "panel"),
    agentHomes: homes
  });

  await syncAgentSessions(options);
  const firstRows = await runSqliteJson(
    options.dbPath,
    "SELECT provider, agent_session_id, title, last_synced_at_ms, source_sig FROM sessions ORDER BY provider, agent_session_id;"
  );
  const firstByKey = new Map(firstRows.map((r) => [`${r.provider}:${r.agent_session_id}`, r]));
  assert.ok(firstByKey.get("claude:claude-stable")?.source_sig, "claude row stores source_sig");
  assert.ok(firstByKey.get("omp:omp-padded")?.source_sig, "omp row stores source_sig");

  // Second sync without any source changes must not rewrite unchanged rows
  await new Promise((resolve) => setTimeout(resolve, 15));
  await syncAgentSessions(options);
  const secondRows = await runSqliteJson(
    options.dbPath,
    "SELECT provider, agent_session_id, title, last_synced_at_ms, source_sig FROM sessions ORDER BY provider, agent_session_id;"
  );
  for (const row of secondRows) {
    const prev = firstByKey.get(`${row.provider}:${row.agent_session_id}`);
    assert.equal(row.last_synced_at_ms, prev.last_synced_at_ms, `unchanged ${row.provider}:${row.agent_session_id} should skip DB rewrite`);
  }

  // In-place same-size + restored-mtime edit on OMP must still invalidate via ctime change
  await jsonl(ompFile, [
    { type: "title", v: 1, title: "OMP new", updatedAt: oldTime.toISOString(), pad: "          " },
    { type: "session", version: 3, id: "omp-padded", cwd: "/tmp/demo", timestamp: oldTime.toISOString() },
    { type: "message", timestamp: oldTime.toISOString(), message: { role: "user", content: [{ type: "text", text: "Hello" }] } }
  ]);
  await utimes(ompFile, oldTime, oldTime);

  await syncAgentSessions(options);
  const afterRows = await runSqliteJson(
    options.dbPath,
    "SELECT provider, agent_session_id, title, last_synced_at_ms FROM sessions WHERE provider IN ('claude', 'omp') ORDER BY provider;"
  );
  const claudeAfter = afterRows.find((r) => r.provider === "claude");
  const ompAfter = afterRows.find((r) => r.provider === "omp");
  assert.equal(ompAfter?.title, "OMP new");
  assert.equal(claudeAfter?.last_synced_at_ms, firstByKey.get("claude:claude-stable")?.last_synced_at_ms);
});

test("stalePolicy purge preserves unchanged cached sessions, removes deleted ones, and recovers on filter toggles", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-purge-exact-"));
  const homes = isolatedHomes(root);
  const { claudeHome, grokHome, codexHome } = homes;
  await Promise.all([mkdir(claudeHome, { recursive: true }), mkdir(grokHome, { recursive: true }), mkdir(codexHome, { recursive: true })]);

  const keepClaude = path.join(claudeHome, "projects", "-tmp-p", "keep-1.jsonl");
  const dropClaude = path.join(claudeHome, "projects", "-tmp-p", "drop-1.jsonl");
  await jsonl(keepClaude, [
    { type: "user", sessionId: "keep-1", cwd: "/tmp/p", timestamp: "2026-01-01T00:00:01Z", message: { content: "Keep me" } }
  ]);
  await jsonl(dropClaude, [
    { type: "user", sessionId: "drop-1", cwd: "/tmp/p", timestamp: "2026-01-01T00:00:02Z", message: { content: "Delete me" } }
  ]);

  const grokMainDir = path.join(grokHome, "sessions", "g", "grok-main");
  const grokSubDir = path.join(grokHome, "sessions", "g", "grok-sub");
  await mkdir(grokMainDir, { recursive: true });
  await mkdir(grokSubDir, { recursive: true });
  await writeFile(path.join(grokMainDir, "summary.json"), JSON.stringify({ info: { id: "grok-main", cwd: "/tmp/p" }, generated_title: "Grok main", updated_at: "2026-01-01T00:00:03Z", num_chat_messages: 2 }));
  await writeFile(path.join(grokSubDir, "summary.json"), JSON.stringify({ info: { id: "grok-sub", cwd: "/tmp/p" }, generated_title: "Grok sub", session_kind: "subagent", updated_at: "2026-01-01T00:00:01Z", num_chat_messages: 2 }));

  const codexDb = path.join(codexHome, "state_1.sqlite");
  sqlite(codexDb, `CREATE TABLE threads(id TEXT,title TEXT,cwd TEXT,updated_at_ms INTEGER,updated_at INTEGER,model TEXT,git_branch TEXT,archived INTEGER,source TEXT,preview TEXT,first_user_message TEXT);
    INSERT INTO threads VALUES('c-active','Active','/tmp/p',4000,NULL,'gpt',NULL,0,NULL,NULL,NULL);
    INSERT INTO threads VALUES('c-arch','Archived','/tmp/p',1000,NULL,'gpt',NULL,1,NULL,NULL,NULL);`);

  const panelHome = path.join(root, "panel");
  const baseOpts = buildSyncOptions({
    panelHome,
    agentHomes: homes,
    sessionSync: { stalePolicy: "purge", showArchivedCodex: false, showSubagentGrok: false }
  });

  await syncAgentSessions(baseOpts);
  let ids = (await runSqliteJson(baseOpts.dbPath, "SELECT provider || ':' || agent_session_id AS k FROM sessions ORDER BY k;")).map((r) => r.k);
  assert.deepEqual(ids, ["claude:drop-1", "claude:keep-1", "codex:c-active", "grok:grok-main"]);

  // Delete one Claude session file, keep the other untouched (hits source_sig cache), and enable archived/subagent filters
  await rm(dropClaude);
  const expandedOpts = buildSyncOptions({
    panelHome,
    agentHomes: homes,
    sessionSync: { stalePolicy: "purge", showArchivedCodex: true, showSubagentGrok: true }
  });
  await syncAgentSessions(expandedOpts);
  ids = (await runSqliteJson(baseOpts.dbPath, "SELECT provider || ':' || agent_session_id AS k FROM sessions ORDER BY k;")).map((r) => r.k);
  assert.deepEqual(ids, ["claude:keep-1", "codex:c-active", "codex:c-arch", "grok:grok-main", "grok:grok-sub"]);

  // Toggle subagent/archived back off with purge: filtered-out sessions must be purged while untouched keep-1 survives
  await syncAgentSessions(baseOpts);
  ids = (await runSqliteJson(baseOpts.dbPath, "SELECT provider || ':' || agent_session_id AS k FROM sessions ORDER BY k;")).map((r) => r.k);
  assert.deepEqual(ids, ["claude:keep-1", "codex:c-active", "grok:grok-main"]);

  // Missing provider home directory must NOT wipe existing catalog rows even under purge
  await rm(claudeHome, { recursive: true, force: true });
  await syncAgentSessions(baseOpts);
  ids = (await runSqliteJson(baseOpts.dbPath, "SELECT provider || ':' || agent_session_id AS k FROM sessions ORDER BY k;")).map((r) => r.k);
  assert.deepEqual(ids, ["claude:keep-1", "codex:c-active", "grok:grok-main"]);
});

test("Cursor cache validates transcript existence on move/delete and Grok invalidates when .cwd changes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-cursor-grok-cache-"));
  const homes = isolatedHomes(root);
  const { cursorHome, grokHome } = homes;
  await Promise.all([mkdir(cursorHome, { recursive: true }), mkdir(grokHome, { recursive: true })]);

  // Cursor CLI chat with transcript in project-a
  const chatDir = path.join(cursorHome, "chats", "ws-1", "cursor-cache-1");
  await mkdir(chatDir, { recursive: true });
  await writeFile(
    path.join(chatDir, "meta.json"),
    JSON.stringify({ schemaVersion: 1, title: "Cursor Cached", cwd: "/tmp/cursor-proj", createdAtMs: 1000, updatedAtMs: 2000, hasConversation: true })
  );
  const transcriptA = path.join(cursorHome, "projects", "project-a", "agent-transcripts", "cursor-cache-1", "cursor-cache-1.jsonl");
  await jsonl(transcriptA, [{ role: "user", message: { content: [{ type: "text", text: "hi" }] } }]);

  // Grok session without info.cwd, relying on group .cwd file
  const grokGroup = path.join(grokHome, "sessions", "group-cwd");
  const grokSessionDir = path.join(grokGroup, "grok-cwd-1");
  await mkdir(grokSessionDir, { recursive: true });
  await writeFile(path.join(grokGroup, ".cwd"), "/tmp/grok-old\n", "utf8");
  await writeFile(
    path.join(grokSessionDir, "summary.json"),
    JSON.stringify({ info: { id: "grok-cwd-1" }, generated_title: "Grok CWD", updated_at: "2026-01-01T00:00:05Z", num_chat_messages: 2 })
  );

  const options = buildSyncOptions({
    panelHome: path.join(root, "panel"),
    agentHomes: homes
  });

  await syncAgentSessions(options);
  let rows = await runSqliteJson(
    options.dbPath,
    "SELECT provider, agent_session_id, project_path, transcript_kind, transcript_refs, last_synced_at_ms, source_sig FROM sessions ORDER BY provider;"
  );
  const cursor1 = rows.find((r) => r.provider === "cursor");
  const grok1 = rows.find((r) => r.provider === "grok");
  assert.ok(cursor1?.source_sig?.startsWith("v1|"), "source_sig includes version prefix");
  assert.equal(cursor1?.transcript_kind, "jsonl");
  assert.ok(cursor1?.transcript_refs?.includes("project-a"));
  assert.equal(grok1?.project_path, "/tmp/grok-old");

  // Second sync without changes hits cache for both Cursor and Grok
  await new Promise((resolve) => setTimeout(resolve, 15));
  await syncAgentSessions(options);
  rows = await runSqliteJson(
    options.dbPath,
    "SELECT provider, last_synced_at_ms FROM sessions ORDER BY provider;"
  );
  assert.equal(rows.find((r) => r.provider === "cursor")?.last_synced_at_ms, cursor1.last_synced_at_ms);
  assert.equal(rows.find((r) => r.provider === "grok")?.last_synced_at_ms, grok1.last_synced_at_ms);

  // Move Cursor transcript from project-a to project-b without touching meta.json, and update Grok .cwd
  await rm(transcriptA);
  const transcriptB = path.join(cursorHome, "projects", "project-b", "agent-transcripts", "cursor-cache-1", "cursor-cache-1.jsonl");
  await jsonl(transcriptB, [{ role: "user", message: { content: [{ type: "text", text: "hi" }] } }]);
  await writeFile(path.join(grokGroup, ".cwd"), "/tmp/grok-new\n", "utf8");

  await syncAgentSessions(options);
  rows = await runSqliteJson(
    options.dbPath,
    "SELECT provider, project_path, transcript_kind, transcript_refs FROM sessions ORDER BY provider;"
  );
  const cursor2 = rows.find((r) => r.provider === "cursor");
  const grok2 = rows.find((r) => r.provider === "grok");
  assert.equal(cursor2?.transcript_kind, "jsonl");
  assert.ok(cursor2?.transcript_refs?.includes("project-b"), "moved transcript updates cached transcript_refs");
  assert.equal(grok2?.project_path, "/tmp/grok-new", "Grok .cwd change invalidates cache");

  // Delete Cursor transcript without touching meta.json -> must fall back to unavailable
  await rm(transcriptB);
  await syncAgentSessions(options);
  rows = await runSqliteJson(
    options.dbPath,
    "SELECT transcript_kind FROM sessions WHERE provider='cursor' AND agent_session_id='cursor-cache-1';"
  );
  assert.equal(rows[0]?.transcript_kind, "unavailable");
});

test("syncAgentSessions deduplicates ACP sessions across omp, claude, pi, opencode, grok, agy, and prime", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-acp-dedup-all-"));
  const homes = {
    codexHome: path.join(root, "codex"),
    claudeHome: path.join(root, "claude"),
    antigravityHome: path.join(root, "agy"),
    grokHome: path.join(root, "grok"),
    opencodeHome: path.join(root, "opencode"),
    piHome: path.join(root, "pi"),
    primeHome: path.join(root, "prime"),
    ompHome: path.join(root, "omp"),
    cursorHome: path.join(root, "cursor"),
    cursorIdeUserDataHome: path.join(root, "cursor-ide"),
    almaHome: path.join(root, "alma")
  };

  // OMP: 1 ACP-backed + 1 native CLI
  await jsonl(path.join(homes.ompHome, "sessions", "omp-acp.jsonl"), [
    { type: "session", id: "omp-acp-1", cwd: "/tmp/omp", timestamp: "2026-01-01T00:00:05Z" },
    { type: "message", timestamp: "2026-01-01T00:00:06Z", message: { role: "user", content: "ACP OMP prompt" } }
  ]);
  await jsonl(path.join(homes.ompHome, "sessions", "omp-cli.jsonl"), [
    { type: "session", id: "omp-cli-1", cwd: "/tmp/omp", timestamp: "2026-01-01T00:00:04Z" },
    { type: "message", timestamp: "2026-01-01T00:00:04Z", message: { role: "user", content: "CLI OMP prompt" } }
  ]);

  // Claude: 1 ACP-backed + 1 native CLI
  await jsonl(path.join(homes.claudeHome, "projects", "-tmp-cl", "claude-acp-1.jsonl"), [
    { type: "user", sessionId: "claude-acp-1", cwd: "/tmp/cl", timestamp: "2026-01-01T00:00:05Z", message: { content: "ACP Claude" } }
  ]);
  await jsonl(path.join(homes.claudeHome, "projects", "-tmp-cl", "claude-cli-1.jsonl"), [
    { type: "user", sessionId: "claude-cli-1", cwd: "/tmp/cl", timestamp: "2026-01-01T00:00:04Z", message: { content: "CLI Claude" } }
  ]);

  // Pi & Prime
  await jsonl(path.join(homes.piHome, "sessions", "pi-acp.jsonl"), [
    { type: "session", id: "pi-acp-1", cwd: "/tmp/pi", timestamp: "2026-01-01T00:00:05Z" },
    { type: "message", timestamp: "2026-01-01T00:00:05Z", message: { role: "user", content: "ACP Pi" } }
  ]);
  await jsonl(path.join(homes.primeHome, "sessions", "prime-acp.jsonl"), [
    { type: "session", id: "prime-acp-1", cwd: "/tmp/prime", timestamp: "2026-01-01T00:00:05Z" },
    { type: "message", timestamp: "2026-01-01T00:00:05Z", message: { role: "user", content: "ACP Prime" } }
  ]);

  // OpenCode SQLite
  await mkdir(homes.opencodeHome, { recursive: true });
  sqlite(
    path.join(homes.opencodeHome, "opencode.db"),
    `CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_updated INTEGER, time_archived INTEGER, model TEXT);
     INSERT INTO session VALUES('oc-acp-1','/tmp/oc','ACP OC',5000,NULL,NULL);
     INSERT INTO session VALUES('oc-cli-1','/tmp/oc','CLI OC',4000,NULL,NULL);`
  );

  // Grok
  const grokAcpDir = path.join(homes.grokHome, "sessions", "g1", "grok-acp-1");
  await mkdir(grokAcpDir, { recursive: true });
  await writeFile(
    path.join(grokAcpDir, "summary.json"),
    JSON.stringify({ info: { id: "grok-acp-1", cwd: "/tmp/grok" }, generated_title: "ACP Grok", updated_at: "2026-01-01T00:00:05Z", num_chat_messages: 2 })
  );

  // Agy
  await jsonl(path.join(homes.antigravityHome, "history.jsonl"), [
    { conversationId: "agy-acp-1", display: "ACP Agy", workspace: "/tmp/agy", timestamp: 5000 }
  ]);

  const panelHome = path.join(root, "panel");
  await jsonl(path.join(panelHome, "acp", "sessions.jsonl"), [
    { id: "chat-omp", title: "OMP Chat", projectPath: "/tmp/omp", provider: "omp", acpSessionId: "omp-acp-1", createdAt: 1, updatedAt: 10, messageCount: 1 },
    { id: "chat-claude", title: "Claude Chat", projectPath: "/tmp/cl", provider: "claude", acpSessionId: "claude-acp-1", createdAt: 1, updatedAt: 9, messageCount: 1 },
    { id: "chat-pi", title: "Pi Chat", projectPath: "/tmp/pi", provider: "pi", acpSessionId: "pi-acp-1", createdAt: 1, updatedAt: 8, messageCount: 1 },
    { id: "chat-prime", title: "Prime Chat", projectPath: "/tmp/prime", provider: "prime", acpSessionId: "prime-acp-1", createdAt: 1, updatedAt: 7, messageCount: 1 },
    { id: "chat-oc", title: "OC Chat", projectPath: "/tmp/oc", provider: "opencode", acpSessionId: "oc-acp-1", createdAt: 1, updatedAt: 6, messageCount: 1 },
    { id: "chat-grok", title: "Grok Chat", projectPath: "/tmp/grok", provider: "grok", acpSessionId: "grok-acp-1", createdAt: 1, updatedAt: 5, messageCount: 1 },
    { id: "chat-agy", title: "Agy Chat", projectPath: "/tmp/agy", provider: "agy", acpSessionId: "agy-acp-1", createdAt: 1, updatedAt: 4, messageCount: 1 }
  ]);

  const options = buildSyncOptions({ panelHome, agentHomes: homes });
  const first = await syncAgentSessions(options);
  assert.deepEqual(
    first.sessions.map((s) => `${s.provider}:${s.id}`).sort(),
    ["claude:claude-cli-1", "omp:omp-cli-1", "opencode:oc-cli-1"]
  );

  // Pre-existing duplicate native rows in catalog.db must be purged on sync without touching provider='chat' rows.
  sqlite(
    options.dbPath,
    `INSERT INTO sessions(provider,agent_session_id,title,project_path,updated_at_ms,archived,hidden)
       VALUES('omp','omp-acp-1','Dup OMP','/tmp/omp',1,0,0),
             ('claude','claude-acp-1','Dup Claude','/tmp/cl',1,0,0),
             ('opencode','oc-acp-1','Dup OC','/tmp/oc',1,0,0);`
  );
  await syncAgentSessions(options);

  const dupRows = await runSqliteJson(
    options.dbPath,
    "SELECT provider, agent_session_id FROM sessions WHERE (provider='omp' AND agent_session_id='omp-acp-1') OR (provider='claude' AND agent_session_id='claude-acp-1') OR (provider='opencode' AND agent_session_id='oc-acp-1');"
  );
  assert.equal(dupRows.length, 0);

  const chatRows = await runSqliteJson(
    options.dbPath,
    "SELECT agent_session_id, acp_provider FROM sessions WHERE provider='chat' ORDER BY agent_session_id;"
  );
  assert.equal(chatRows.length, 7);
});

test("subagent visibility defaults to hidden across OMP, Pi, Prime, Claude, OpenCode and cleans up catalog rows when disabled even with stalePolicy off", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-subagent-all-"));
  const homes = isolatedHomes(root);
  await Promise.all(Object.values(homes).map((dir) => mkdir(dir, { recursive: true })));

  // Codex: main + subagent
  const codexDb = path.join(homes.codexHome, "state_1.sqlite");
  sqlite(
    codexDb,
    `CREATE TABLE threads(id TEXT,title TEXT,cwd TEXT,updated_at_ms INTEGER,updated_at INTEGER,model TEXT,git_branch TEXT,archived INTEGER,source TEXT,preview TEXT,first_user_message TEXT);
     INSERT INTO threads VALUES('codex-main','Codex Main','/tmp/c',2000,NULL,'gpt','main',0,'cli',NULL,NULL);
     INSERT INTO threads VALUES('codex-sub','Codex Sub','/tmp/c',1500,NULL,'gpt','main',0,'{"subagent":"review"}',NULL,NULL);`
  );

  // OMP: main + parentSession subagent + nested subagent without parentSession
  await jsonl(path.join(homes.ompHome, "sessions", "-tmp-omp", "omp-main.jsonl"), [
    { type: "session", version: 3, id: "omp-main", cwd: "/tmp/omp", timestamp: "2026-01-01T00:00:10Z" },
    { type: "message", timestamp: "2026-01-01T00:00:11Z", message: { role: "user", content: "OMP main" } }
  ]);
  await jsonl(path.join(homes.ompHome, "sessions", "-tmp-omp", "omp-main", "sub-parent.jsonl"), [
    { type: "session", version: 3, id: "omp-sub-parent", cwd: "/tmp/omp", parentSession: "/tmp/omp/omp-main.jsonl", timestamp: "2026-01-01T00:00:12Z" },
    { type: "message", timestamp: "2026-01-01T00:00:12Z", message: { role: "user", content: "OMP sub with parent" } }
  ]);
  await jsonl(path.join(homes.ompHome, "sessions", "-tmp-omp", "omp-main", "sub-nested.jsonl"), [
    { type: "session", version: 3, id: "omp-sub-nested", cwd: "/tmp/omp", timestamp: "2026-01-01T00:00:13Z" },
    { type: "message", timestamp: "2026-01-01T00:00:13Z", message: { role: "user", content: "OMP nested sub without parentSession" } }
  ]);

  // Pi & Prime: main + subagent
  await jsonl(path.join(homes.piHome, "sessions", "-tmp-pi", "pi-main.jsonl"), [
    { type: "session", id: "pi-main", cwd: "/tmp/pi", timestamp: "2026-01-01T00:00:10Z" },
    { type: "message", timestamp: "2026-01-01T00:00:11Z", message: { role: "user", content: "Pi main" } }
  ]);
  await jsonl(path.join(homes.piHome, "sessions", "-tmp-pi", "pi-main", "pi-sub.jsonl"), [
    { type: "session", id: "pi-sub", cwd: "/tmp/pi", parentSession: "/tmp/pi/pi-main.jsonl", timestamp: "2026-01-01T00:00:12Z" },
    { type: "message", timestamp: "2026-01-01T00:00:12Z", message: { role: "user", content: "Pi sub" } }
  ]);
  await jsonl(path.join(homes.primeHome, "sessions", "-tmp-prime", "prime-main.jsonl"), [
    { type: "session", id: "prime-main", cwd: "/tmp/prime", timestamp: "2026-01-01T00:00:10Z" },
    { type: "message", timestamp: "2026-01-01T00:00:11Z", message: { role: "user", content: "Prime main" } }
  ]);
  await jsonl(path.join(homes.primeHome, "sessions", "-tmp-prime", "prime-main", "prime-sub.jsonl"), [
    { type: "session", id: "prime-sub", cwd: "/tmp/prime", parentSession: "/tmp/prime/prime-main.jsonl", timestamp: "2026-01-01T00:00:12Z" },
    { type: "message", timestamp: "2026-01-01T00:00:12Z", message: { role: "user", content: "Prime sub" } }
  ]);

  // Claude: main + subagents/agent-*.jsonl + isSidechain
  await jsonl(path.join(homes.claudeHome, "projects", "-tmp-cl", "claude-main.jsonl"), [
    { type: "user", sessionId: "claude-main", cwd: "/tmp/cl", timestamp: "2026-01-01T00:00:10Z", message: { content: "Claude main" } }
  ]);
  await jsonl(path.join(homes.claudeHome, "projects", "-tmp-cl", "claude-main", "subagents", "agent-1.jsonl"), [
    { type: "user", sessionId: "claude-sub-dir", cwd: "/tmp/cl", timestamp: "2026-01-01T00:00:11Z", message: { content: "Claude sub dir" } }
  ]);
  await jsonl(path.join(homes.claudeHome, "projects", "-tmp-cl", "sidechain.jsonl"), [
    { type: "user", sessionId: "claude-sub-sidechain", isSidechain: true, cwd: "/tmp/cl", timestamp: "2026-01-01T00:00:12Z", message: { content: "Claude sidechain" } }
  ]);

  // OpenCode: main + parent_id subagent
  const opencodeDb = path.join(homes.opencodeHome, "opencode.db");
  sqlite(
    opencodeDb,
    `CREATE TABLE session(id TEXT,directory TEXT,title TEXT,time_updated INTEGER,time_archived INTEGER,model TEXT,parent_id TEXT);
     INSERT INTO session VALUES('oc-main','/tmp/oc','OC Main',6000,NULL,NULL,NULL);
     INSERT INTO session VALUES('oc-sub','/tmp/oc','OC Sub',5500,NULL,NULL,'oc-main');`
  );

  const panelHome = path.join(root, "panel");
  const defaultOpts = buildSyncOptions({
    panelHome,
    agentHomes: homes,
    sessionSync: { stalePolicy: "off" }
  });

  // 1. Default: all subagents are hidden
  await syncAgentSessions(defaultOpts);
  let rows = await runSqliteJson(
    defaultOpts.dbPath,
    "SELECT provider || ':' || agent_session_id AS k, source FROM sessions ORDER BY k;"
  );
  assert.deepEqual(rows.map((r) => r.k), [
    "claude:claude-main",
    "codex:codex-main",
    "omp:omp-main",
    "opencode:oc-main",
    "pi:pi-main",
    "prime:prime-main"
  ]);

  // 2. Enable all subagent toggles: all subagents appear with source containing 'subagent'
  const showAllOpts = buildSyncOptions({
    panelHome,
    agentHomes: homes,
    sessionSync: {
      stalePolicy: "off",
      showSubagentCodex: true,
      showSubagentClaude: true,
      showSubagentOpenCode: true,
      showSubagentPi: true,
      showSubagentPrime: true,
      showSubagentOmp: true
    }
  });
  await syncAgentSessions(showAllOpts);
  rows = await runSqliteJson(
    defaultOpts.dbPath,
    "SELECT provider || ':' || agent_session_id AS k, source FROM sessions ORDER BY k;"
  );
  assert.deepEqual(rows.map((r) => r.k), [
    "claude:claude-main",
    "claude:claude-sub-dir",
    "claude:claude-sub-sidechain",
    "codex:codex-main",
    "codex:codex-sub",
    "omp:omp-main",
    "omp:omp-sub-nested",
    "omp:omp-sub-parent",
    "opencode:oc-main",
    "opencode:oc-sub",
    "pi:pi-main",
    "pi:pi-sub",
    "prime:prime-main",
    "prime:prime-sub"
  ]);
  for (const subKey of ["claude:claude-sub-dir", "claude:claude-sub-sidechain", "omp:omp-sub-nested", "omp:omp-sub-parent", "opencode:oc-sub", "pi:pi-sub", "prime:prime-sub"]) {
    const row = rows.find((r) => r.k === subKey);
    assert.equal(row?.source, "subagent", `${subKey} should be tagged with source=subagent`);
  }

  // 3. Toggle back to default (false) with stalePolicy='off': all subagent rows must be cleaned up
  await syncAgentSessions(defaultOpts);
  rows = await runSqliteJson(
    defaultOpts.dbPath,
    "SELECT provider || ':' || agent_session_id AS k FROM sessions ORDER BY k;"
  );
  assert.deepEqual(rows.map((r) => r.k), [
    "claude:claude-main",
    "codex:codex-main",
    "omp:omp-main",
    "opencode:oc-main",
    "pi:pi-main",
    "prime:prime-main"
  ]);
});

test("excludes native omp sessions rooted in panelHome/long-chat from catalog sync", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-long-chat-sync-"));
  try {
    const panelHome = path.join(root, "panel");
    const longChatDir = path.join(panelHome, "long-chat");
    const ompHome = path.join(root, "omp");
    await mkdir(longChatDir, { recursive: true });
    await jsonl(path.join(ompHome, "sessions", "long-chat-bucket", "2026-12-30T00-00-00Z_omp-lc-orphan.jsonl"), [
      { type: "session", id: "omp-lc-orphan", cwd: longChatDir, timestamp: "2026-12-30T00:00:00Z" },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "Internal long chat turn" }] } }
    ]);
    await jsonl(path.join(ompHome, "sessions", "normal-bucket", "2026-12-30T00-00-00Z_omp-regular.jsonl"), [
      { type: "session", id: "omp-regular", cwd: "/tmp/normal-project", timestamp: "2026-12-30T00:00:00Z" },
      { type: "message", message: { role: "user", content: [{ type: "text", text: "Regular omp turn" }] } }
    ]);

    const opts = buildSyncOptions({
      panelHome,
      agentHomes: {
        codexHome: path.join(root, "empty-codex"),
        claudeHome: path.join(root, "empty-claude"),
        antigravityHome: path.join(root, "empty-agy"),
        grokHome: path.join(root, "empty-grok"),
        opencodeHome: path.join(root, "empty-oc"),
        piHome: path.join(root, "empty-pi"),
        primeHome: path.join(root, "empty-prime"),
        ompHome,
        cursorHome: path.join(root, "empty-cursor"),
        cursorIdeUserDataHome: path.join(root, "empty-cursor-ide"),
        almaHome: path.join(root, "empty-alma")
      }
    });
    await syncAgentSessions(opts);
    const rows = await runSqliteJson(
      opts.dbPath,
      "SELECT provider, agent_session_id FROM sessions ORDER BY agent_session_id;"
    );
    assert.deepEqual(rows, [{ provider: "omp", agent_session_id: "omp-regular" }]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves ACP record source='long-chat' across full catalog sync", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-long-chat-source-"));
  try {
    const panelHome = path.join(root, "panel");
    const longChatDir = path.join(panelHome, "long-chat");
    await mkdir(longChatDir, { recursive: true });
    await jsonl(path.join(panelHome, "acp", "sessions.jsonl"), [
      {
        id: "lc-1",
        title: "Long Chat",
        projectPath: longChatDir,
        provider: "omp",
        source: "long-chat",
        createdAt: 1000,
        updatedAt: 2000,
        messageCount: 4
      },
      {
        id: "acp-1",
        title: "Regular ACP",
        projectPath: "/tmp/regular",
        provider: "omp",
        createdAt: 1000,
        updatedAt: 1500,
        messageCount: 2
      }
    ]);

    const opts = buildSyncOptions({
      panelHome,
      agentHomes: {
        codexHome: path.join(root, "empty-codex"),
        claudeHome: path.join(root, "empty-claude"),
        antigravityHome: path.join(root, "empty-agy"),
        grokHome: path.join(root, "empty-grok"),
        opencodeHome: path.join(root, "empty-oc"),
        piHome: path.join(root, "empty-pi"),
        primeHome: path.join(root, "empty-prime"),
        ompHome: path.join(root, "empty-omp"),
        cursorHome: path.join(root, "empty-cursor"),
        cursorIdeUserDataHome: path.join(root, "empty-cursor-ide"),
        almaHome: path.join(root, "empty-alma")
      }
    });
    await syncAgentSessions(opts);
    const rows = await runSqliteJson(
      opts.dbPath,
      "SELECT agent_session_id, source FROM sessions WHERE provider = 'chat' ORDER BY agent_session_id;"
    );
    assert.deepEqual(rows, [
      { agent_session_id: "acp-1", source: "acp" },
      { agent_session_id: "lc-1", source: "long-chat" }
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
