#!/usr/bin/env node

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const require = createRequire(import.meta.url);

const { ensureCatalogSchema } = require("../out/catalog/db.js");
const {
  setSessionGtdStatus,
  clearSessionGtdStatus,
  clearSessionGtdByStatus,
  getSessionGtdStatus,
  loadSessionGtdMap,
  querySessionsByGtdStatus
} = require("../out/catalog/gtd.js");
const { buildProjectFilterScope } = require("../out/filter/projectFilter.js");
const { runSqlite } = require("../out/history/sqlite.js");

const tempDir = await mkdtemp(join(tmpdir(), "agent-resume-panel-gtd-"));
const dbPath = join(tempDir, "catalog.db");

try {
  await ensureCatalogSchema(dbPath);
  await runSqlite(
    dbPath,
    `INSERT INTO sessions (
      provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden
    ) VALUES (
      'codex', 'sess-1', 'Test Session', '/tmp/project', 1000, 0, 0
    ), (
      'codex', 'sess-2', 'Other Project Done', '/tmp/other', 1001, 0, 0
    ), (
      'codex', 'sess-3', 'Scoped Project Done', '/tmp/project', 1002, 0, 0
    ), (
      'codex', 'sess-4', 'Next Session', '/tmp/project', 1003, 0, 0
    );`
  );

  await setSessionGtdStatus(dbPath, { provider: "codex", id: "sess-1" }, "next");
  assert.equal(await getSessionGtdStatus(dbPath, "codex", "sess-1"), "next");

  const map = await loadSessionGtdMap(dbPath);
  assert.equal(map["codex:sess-1"], "next");

  await setSessionGtdStatus(dbPath, { provider: "codex", id: "sess-1" }, "done");
  assert.equal(await getSessionGtdStatus(dbPath, "codex", "sess-1"), "done");

  const sessions = await querySessionsByGtdStatus(dbPath, "done");
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, "sess-1");

  await clearSessionGtdStatus(dbPath, { provider: "codex", id: "sess-1" });
  assert.equal(await getSessionGtdStatus(dbPath, "codex", "sess-1"), undefined);

  await setSessionGtdStatus(dbPath, { provider: "codex", id: "sess-2" }, "done");
  await setSessionGtdStatus(dbPath, { provider: "codex", id: "sess-3" }, "done");
  await setSessionGtdStatus(dbPath, { provider: "codex", id: "sess-4" }, "next");

  const scope = buildProjectFilterScope(["/tmp/project"]);
  await clearSessionGtdByStatus(dbPath, "done", scope);
  assert.equal(await getSessionGtdStatus(dbPath, "codex", "sess-3"), undefined);
  assert.equal(await getSessionGtdStatus(dbPath, "codex", "sess-2"), "done");
  assert.equal(await getSessionGtdStatus(dbPath, "codex", "sess-4"), "next");

  await clearSessionGtdByStatus(dbPath, "done");
  assert.equal(await getSessionGtdStatus(dbPath, "codex", "sess-2"), undefined);
  assert.equal(await getSessionGtdStatus(dbPath, "codex", "sess-4"), "next");

  console.log("session-gtd-catalog.test.mjs: all assertions passed");
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
