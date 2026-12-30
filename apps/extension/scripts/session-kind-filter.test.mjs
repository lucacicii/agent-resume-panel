#!/usr/bin/env node

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const require = createRequire(import.meta.url);

const { upsertAcpSessionInCatalog } = require("@agent-resume/core");
const { syncAgentSessions } = require("@agent-resume/core/extension");
const { providerRegistry, resolvePluginSettings } = require("@agent-resume/core");
const { ensureCatalogSchema } = require("../out/catalog/db.js");
const { archiveProjectInCatalog } = require("../out/catalog/projects.js");
const { archiveSessionsInCatalog } = require("../out/catalog/mutations.js");
const {
  queryArchivedProjects,
  queryArchivedProjectSessionsPage,
  queryProjectGroupSummaries,
  queryProjectSessionsPage,
  queryRecentSessionsPage,
  queryStandaloneArchivedSessionsPage
} = require("../out/catalog/query.js");

async function writeJsonl(filePath, rows) {
  await mkdir(join(filePath, ".."), { recursive: true });
  await writeFile(filePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

function buildSyncOptions(root, dbPath) {
  const rawHomes = {
    codexHome: join(root, "codex"),
    claudeHome: join(root, "claude"),
    antigravityHome: join(root, "agy"),
    grokHome: join(root, "grok"),
    opencodeHome: join(root, "opencode"),
    piHome: join(root, "pi"),
    primeHome: join(root, "prime"),
    ompHome: join(root, "omp"),
    cursorHome: join(root, "cursor"),
    cursorIdeUserDataHome: join(root, "cursor-ide"),
    almaHome: join(root, "alma")
  };
  return {
    dbPath,
    panelHome: join(root, "panel"),
    pluginSettings: resolvePluginSettings(providerRegistry, (key) => rawHomes[key]),
    stalePolicy: "off"
  };
}

const tempRoot = await mkdtemp(join(tmpdir(), "agent-resume-ext-kind-"));
const panelHome = join(tempRoot, "panel");
const dbPath = join(panelHome, "catalog.db");
const projectA = join(tempRoot, "workspace-a");
const projectB = join(tempRoot, "workspace-b");
await mkdir(projectA, { recursive: true });
await mkdir(projectB, { recursive: true });

try {
  await ensureCatalogSchema(dbPath);
  const opts = buildSyncOptions(tempRoot, dbPath);

  await writeJsonl(join(opts.pluginSettings.homes.pi, "sessions", "2026-12-01_a.jsonl"), [
    { type: "session", id: "pi-a-1", timestamp: "2026-12-01T10:00:00.000Z", cwd: projectA },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "CLI Task A" }] } }
  ]);
  await writeJsonl(join(opts.pluginSettings.homes.pi, "sessions", "2026-12-01_b.jsonl"), [
    { type: "session", id: "pi-b-1", timestamp: "2026-12-01T11:00:00.000Z", cwd: projectB },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "CLI Task B" }] } }
  ]);
  await writeJsonl(join(opts.pluginSettings.homes.pi, "sessions", "2026-12-01_arch.jsonl"), [
    { type: "session", id: "pi-arch-1", timestamp: "2026-12-01T09:00:00.000Z", cwd: projectA },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "CLI Archived" }] } }
  ]);

  await syncAgentSessions(opts);

  await upsertAcpSessionInCatalog(dbPath, panelHome, {
    id: "acp-a-1",
    title: "ACP Chat A",
    projectPath: projectA,
    acpProvider: "codex",
    updatedAt: Date.parse("2026-12-01T12:00:00.000Z"),
    messageCount: 2
  });
  await upsertAcpSessionInCatalog(dbPath, panelHome, {
    id: "acp-arch-1",
    title: "ACP Archived",
    projectPath: projectA,
    acpProvider: "claude",
    updatedAt: Date.parse("2026-12-01T08:00:00.000Z"),
    messageCount: 1
  });
  await upsertAcpSessionInCatalog(dbPath, panelHome, {
    id: "long-chat-1",
    title: "Long Chat",
    projectPath: join(panelHome, "long-chat"),
    acpProvider: "omp",
    updatedAt: Date.parse("2026-12-01T13:00:00.000Z"),
    messageCount: 0,
    source: "long-chat"
  });

  // 1. Recent sessions filter (Long Chat lives in the pinned sidebar header, excluded from list)
  const allRecent = await queryRecentSessionsPage(dbPath, { limit: 20, sessionKindFilter: "all" });
  const cliRecent = await queryRecentSessionsPage(dbPath, { limit: 20, sessionKindFilter: "cli" });
  const acpRecent = await queryRecentSessionsPage(dbPath, { limit: 20, sessionKindFilter: "acp" });
  assert.equal(allRecent.total, 5);
  assert.equal(cliRecent.total, 3);
  assert.equal(acpRecent.total, 2);
  assert.ok(allRecent.sessions.every((s) => s.id !== "long-chat-1"));
  assert.ok(cliRecent.sessions.every((s) => s.provider !== "chat"));
  assert.ok(acpRecent.sessions.every((s) => s.provider === "chat" && s.id !== "long-chat-1"));

  // 2. Project groups & project sessions filter
  const acpGroups = await queryProjectGroupSummaries(dbPath, [], undefined, "acp");
  assert.equal(acpGroups.length, 1, "only projectA has ACP sessions");
  assert.equal(acpGroups[0].sessionCount, 2);

  const cliProjectA = await queryProjectSessionsPage(dbPath, {
    projectPath: projectA,
    limit: 20,
    sessionKindFilter: "cli"
  });
  assert.equal(cliProjectA.total, 2);
  assert.ok(cliProjectA.sessions.every((s) => s.provider !== "chat"));

  // 3. Standalone archived filter
  await archiveSessionsInCatalog(dbPath, [
    { provider: "pi", id: "pi-arch-1", title: "CLI Archived", projectPath: projectA, updatedAt: 0 },
    { provider: "chat", id: "acp-arch-1", title: "ACP Archived", projectPath: projectA, updatedAt: 0 }
  ]);
  const standaloneAcp = await queryStandaloneArchivedSessionsPage(dbPath, {
    limit: 20,
    sessionKindFilter: "acp"
  });
  assert.equal(standaloneAcp.total, 1);
  assert.equal(standaloneAcp.sessions[0].id, "acp-arch-1");

  // 4. Archived project filter (projectB has ONLY CLI, no ACP)
  await archiveProjectInCatalog(dbPath, projectB);
  const archProjectsCli = await queryArchivedProjects(dbPath, undefined, "cli");
  const archProjectsAcp = await queryArchivedProjects(dbPath, undefined, "acp");
  assert.equal(archProjectsCli.length, 1);
  assert.equal(archProjectsAcp.length, 0, "projectB with only CLI sessions should be excluded under ACP filter");

  const archProjCliSessions = await queryArchivedProjectSessionsPage(dbPath, {
    projectPath: projectB,
    limit: 20,
    sessionKindFilter: "cli"
  });
  assert.equal(archProjCliSessions.total, 1);

  console.log("session-kind-filter.test.mjs: all assertions passed");
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
