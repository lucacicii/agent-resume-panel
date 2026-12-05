import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearSessionGtdByStatus,
  clearSessionGtdStatus,
  clearSessionsGtdStatus,
  ensureExtensionCatalogSchema,
  loadSessionGtdMap,
  runSqlite,
  setSessionGtdStatus,
  setSessionsGtdStatus
} from "../dist/index.js";

test("session GTD status map supports set and clear", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-gtd-store-"));
  const catalogDb = path.join(panelHome, "catalog.db");
  try {
    await ensureExtensionCatalogSchema(catalogDb);
    await setSessionGtdStatus(catalogDb, "codex", "session-1", "next");
    await setSessionGtdStatus(catalogDb, "claude", "session-2", "waiting");
    await setSessionGtdStatus(catalogDb, "codex", "session-3", "done");

    assert.deepEqual(await loadSessionGtdMap(catalogDb), {
      "codex:session-1": "next",
      "claude:session-2": "waiting",
      "codex:session-3": "done"
    });

    await clearSessionGtdStatus(catalogDb, "codex", "session-1");
    assert.deepEqual(await loadSessionGtdMap(catalogDb), {
      "claude:session-2": "waiting",
      "codex:session-3": "done"
    });

    await runSqlite(
      catalogDb,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden)
       VALUES
         ('codex', 'session-1', 'S1', '/tmp/proj-a', 1000, 0, 0),
         ('claude', 'session-2', 'S2', '/tmp/proj-b', 1001, 0, 0),
         ('codex', 'session-3', 'S3', '/tmp/proj-a', 1002, 0, 0);`
    );

    const setCount = await setSessionsGtdStatus(
      catalogDb,
      [
        { provider: "codex", id: "session-1" },
        { provider: "claude", id: "session-2" }
      ],
      "done"
    );
    assert.equal(setCount, 2);

    const scopedCleared = await clearSessionGtdByStatus(catalogDb, "done", "/tmp/proj-a");
    assert.equal(scopedCleared, 2);
    assert.deepEqual(await loadSessionGtdMap(catalogDb), {
      "claude:session-2": "done"
    });

    const clearedTarget = await clearSessionsGtdStatus(catalogDb, [{ provider: "claude", id: "session-2" }]);
    assert.equal(clearedTarget, 1);
    assert.deepEqual(await loadSessionGtdMap(catalogDb), {});
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});
