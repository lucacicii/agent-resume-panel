#!/usr/bin/env node

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);

const { renameAcpSession } = require("../out/history/rename/index.js");
const {
  catalogDbPath,
  clearUserTitleInCatalog,
  DEFAULT_AGENT_HOMES,
  defaultAlmaHome,
  defaultCursorIdeUserDataHome,
  ensureExtensionCatalogSchema,
  getCatalogSessionDetail,
  insertAcpSessionRecord,
  listBackgroundAutoRenameCandidates,
  loadAcpSessionRecords,
  providerRegistry,
  resolvePluginSettings,
  runSqliteJson,
  serializeOmpTitleSlot,
  setUserTitleIfUnsetInCatalog,
  setUserTitleInCatalog,
  syncAgentSessions,
  upsertAcpSessionInCatalog
} = require("../../../packages/core/dist/index.js");

async function jsonl(file, rows) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8");
}

function buildSyncOptions(panelHome, homes) {
  const rawHomes = {
    codexHome: homes.codexHome,
    claudeHome: homes.claudeHome,
    antigravityHome: homes.antigravityHome,
    grokHome: homes.grokHome,
    opencodeHome: homes.opencodeHome,
    piHome: homes.piHome,
    primeHome: homes.primeHome,
    ompHome: homes.ompHome,
    cursorHome: homes.cursorHome || DEFAULT_AGENT_HOMES.cursorHome,
    cursorIdeUserDataHome: homes.cursorIdeUserDataHome || defaultCursorIdeUserDataHome(),
    almaHome: homes.almaHome || defaultAlmaHome()
  };
  return {
    dbPath: catalogDbPath(panelHome),
    panelHome,
    pluginSettings: resolvePluginSettings(providerRegistry, (key) => rawHomes[key]),
    stalePolicy: "off"
  };
}

test("external agent rename stays strictly catalog-only, preserves native files and title, and supports reset", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-catalog-only-rename-"));
  const panelHome = path.join(root, "panel");
  const ompHome = path.join(root, "omp");
  const piHome = path.join(root, "pi");
  const claudeHome = path.join(root, "claude");
  const projectPath = path.join(root, "project");
  const pastTime = new Date("2026-01-10T12:00:00.000Z");

  try {
    await mkdir(projectPath, { recursive: true });

    const ompFile = path.join(ompHome, "sessions", "-proj", "2026-01-10T12-00-00-000Z_omp-1.jsonl");
    await mkdir(path.dirname(ompFile), { recursive: true });
    const ompSlot = serializeOmpTitleSlot({ title: "Original OMP Title", source: "auto" }).toString("utf8");
    const ompContent =
      ompSlot +
      `${JSON.stringify({ type: "session", version: 3, id: "omp-1", timestamp: "2026-01-10T12:00:00.000Z", cwd: projectPath })}\n` +
      `${JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-10T12:00:01.000Z", message: { role: "user", content: "hello omp" } })}\n`;
    await writeFile(ompFile, ompContent, "utf8");
    await utimes(ompFile, pastTime, pastTime);

    const piFile = path.join(piHome, "sessions", "-proj", "2026-01-10T12-00-00-000Z_pi-1.jsonl");
    await jsonl(piFile, [
      { type: "session", version: 3, id: "pi-1", timestamp: "2026-01-10T12:00:00.000Z", cwd: projectPath },
      { type: "message", id: "p1", parentId: null, timestamp: "2026-01-10T12:00:01.000Z", message: { role: "user", content: "Original Pi Prompt" } }
    ]);
    await utimes(piFile, pastTime, pastTime);

    const claudeFile = path.join(claudeHome, "projects", "demo", "claude-1.jsonl");
    await jsonl(claudeFile, [
      { type: "user", sessionId: "claude-1", cwd: projectPath, timestamp: "2026-01-10T12:00:00.000Z", message: { role: "user", content: "Original Claude Prompt" } }
    ]);
    await utimes(claudeFile, pastTime, pastTime);

    const syncOptions = buildSyncOptions(panelHome, {
      codexHome: path.join(root, "missing-codex"),
      claudeHome,
      antigravityHome: path.join(root, "missing-agy"),
      grokHome: path.join(root, "missing-grok"),
      opencodeHome: path.join(root, "missing-opencode"),
      piHome,
      primeHome: path.join(root, "missing-prime"),
      ompHome
    });
    const dbPath = syncOptions.dbPath;
    await syncAgentSessions(syncOptions);

    const ompStatBefore = await stat(ompFile);
    const piStatBefore = await stat(piFile);
    const claudeStatBefore = await stat(claudeFile);
    const piRawBefore = await readFile(piFile, "utf8");
    const claudeRawBefore = await readFile(claudeFile, "utf8");

    // Manual panel rename for OMP and Claude
    const savedOmp = await setUserTitleInCatalog(dbPath, "omp", "omp-1", "  插件专用   OMP 名称  ");
    assert.equal(savedOmp, "插件专用 OMP 名称");
    await setUserTitleInCatalog(dbPath, "claude", "claude-1", "Panel Claude Name");

    // Background auto-rename (if unset) for Pi
    const piUpdated = await setUserTitleIfUnsetInCatalog(dbPath, "pi", "pi-1", "Auto Pi Panel Name");
    assert.equal(piUpdated, true);
    const ompSkipped = await setUserTitleIfUnsetInCatalog(dbPath, "omp", "omp-1", "Should Not Overwrite");
    assert.equal(ompSkipped, false);

    // Native files must be 100% untouched (bytes, inode, mtime)
    assert.equal(await readFile(ompFile, "utf8"), ompContent);
    assert.equal((await stat(ompFile)).ino, ompStatBefore.ino);
    assert.equal((await stat(ompFile)).mtimeMs, ompStatBefore.mtimeMs);

    assert.equal(await readFile(piFile, "utf8"), piRawBefore);
    assert.equal((await stat(piFile)).ino, piStatBefore.ino);
    assert.equal((await stat(piFile)).mtimeMs, piStatBefore.mtimeMs);

    assert.equal(await readFile(claudeFile, "utf8"), claudeRawBefore);
    assert.equal((await stat(claudeFile)).ino, claudeStatBefore.ino);
    assert.equal((await stat(claudeFile)).mtimeMs, claudeStatBefore.mtimeMs);

    // Catalog preserves native title in `title` and panel name in `user_title`
    const ompDetail = await getCatalogSessionDetail(dbPath, "omp", "omp-1");
    assert.equal(ompDetail?.session.title, "插件专用 OMP 名称");
    assert.equal(ompDetail?.session.nativeTitle, "Original OMP Title");
    assert.equal(ompDetail?.session.titleOverridden, true);

    // Re-syncing must keep user_title and native updatedAt intact
    await syncAgentSessions(syncOptions);
    const afterSync = await getCatalogSessionDetail(dbPath, "omp", "omp-1");
    assert.equal(afterSync?.session.title, "插件专用 OMP 名称");
    assert.equal(afterSync?.session.nativeTitle, "Original OMP Title");
    assert.equal(afterSync?.session.titleOverridden, true);
    assert.equal(afterSync?.session.updatedAt, ompDetail?.session.updatedAt);

    // Clearing user_title restores original title and suppresses background auto-rename
    const restored = await clearUserTitleInCatalog(dbPath, "omp", "omp-1");
    assert.equal(restored, "Original OMP Title");
    const restoredDetail = await getCatalogSessionDetail(dbPath, "omp", "omp-1");
    assert.equal(restoredDetail?.session.title, "Original OMP Title");
    assert.equal(restoredDetail?.session.nativeTitle, undefined);
    assert.equal(restoredDetail?.session.titleOverridden, undefined);

    const autoRenameCandidates = await listBackgroundAutoRenameCandidates(dbPath, {
      idleMs: 0,
      maxAgeMs: 365 * 24 * 60 * 60 * 1000,
      limit: 50,
      nowMs: pastTime.getTime() + 60_000
    });
    assert.equal(
      autoRenameCandidates.some((s) => s.provider === "omp" && s.id === "omp-1"),
      false,
      "manually restored session must not immediately become an auto-rename candidate"
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("panel-owned ACP chat rename updates acp/sessions.jsonl and catalog user_title", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-acp-rename-"));
  const panelHome = path.join(root, "panel");
  const dbPath = catalogDbPath(panelHome);
  const originalUpdatedAt = Date.parse("2026-01-11T08:00:00.000Z");

  try {
    await ensureExtensionCatalogSchema(dbPath);
    const acpRecord = {
      id: "acp-chat-1",
      provider: "claude",
      projectPath: root,
      title: "Original ACP Title",
      createdAt: originalUpdatedAt - 10_000,
      updatedAt: originalUpdatedAt,
      messageCount: 3
    };
    await insertAcpSessionRecord(panelHome, acpRecord);
    await upsertAcpSessionInCatalog(dbPath, panelHome, {
      id: acpRecord.id,
      title: acpRecord.title,
      projectPath: acpRecord.projectPath,
      acpProvider: acpRecord.provider,
      updatedAt: acpRecord.updatedAt,
      messageCount: acpRecord.messageCount
    });

    await renameAcpSession(
      panelHome,
      {
        provider: "chat",
        id: acpRecord.id,
        title: acpRecord.title,
        projectPath: root,
        updatedAt: originalUpdatedAt
      },
      "Renamed ACP Chat"
    );
    await setUserTitleInCatalog(dbPath, "chat", acpRecord.id, "Renamed ACP Chat");

    const records = await loadAcpSessionRecords(panelHome);
    assert.equal(records.length, 1);
    assert.equal(records[0].title, "Renamed ACP Chat");
    assert.equal(records[0].updatedAt, originalUpdatedAt);

    const rows = await runSqliteJson(
      dbPath,
      `SELECT title, user_title, updated_at_ms FROM sessions WHERE provider = 'chat' AND agent_session_id = 'acp-chat-1';`
    );
    assert.equal(rows[0]?.user_title, "Renamed ACP Chat");
    assert.equal(Number(rows[0]?.updated_at_ms), originalUpdatedAt);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
