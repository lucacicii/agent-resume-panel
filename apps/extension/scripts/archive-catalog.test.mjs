#!/usr/bin/env node

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const require = createRequire(import.meta.url);

const { syncAgentSessions } = require("@agent-resume/core/extension");
const { ensureCatalogSchema } = require("../out/catalog/db.js");
const {
  archiveProjectInCatalog,
  unarchiveProjectInCatalog
} = require("../out/catalog/projects.js");
const {
  archiveSessionsInCatalog,
  unarchiveSessionsInCatalog
} = require("../out/catalog/mutations.js");
const {
  queryArchivedProjects,
  queryArchivedProjectSessionsPage,
  queryFilteredSessionsPage,
  queryManagerStats,
  queryProjectGroupSummaries,
  queryRecentSessionsPage,
  queryStandaloneArchivedSessionsPage
} = require("../out/catalog/query.js");

async function writeJsonl(filePath, rows) {
  await mkdir(join(filePath, ".."), { recursive: true });
  await writeFile(filePath, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
}

function buildSyncOptions(root, dbPath, projectDir) {
  return {
    dbPath,
    panelHome: join(root, "panel"),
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
    almaHome: join(root, "alma"),
    stalePolicy: "off",
    showArchivedCodex: false,
    showArchivedOpenCode: false,
    showSubagentCodex: false,
    showSubagentClaude: false,
    showSubagentGrok: false,
    showSubagentOpenCode: false,
    showSubagentPi: false,
    showSubagentPrime: false,
    showSubagentOmp: false,
    showArchivedCursorIde: false,
    showSubagentCursorIde: false,
    showIncognitoAlma: false,
    showSubagentAlma: false,
    showTempWorkspaceAlma: false,
    _projectDir: projectDir
  };
}

const tempRoot = await mkdtemp(join(tmpdir(), "agent-resume-ext-archive-"));
const dbPath = join(tempRoot, "panel", "catalog.db");
const projectA = join(tempRoot, "workspace-a");
const projectB = join(tempRoot, "workspace-b");
await mkdir(projectA, { recursive: true });
await mkdir(projectB, { recursive: true });

try {
  await ensureCatalogSchema(dbPath);
  const opts = buildSyncOptions(tempRoot, dbPath, projectA);

  const oldFile = join(opts.piHome, "sessions", "2026-11-30_old.jsonl");
  const otherFile = join(opts.piHome, "sessions", "2026-11-30_other.jsonl");
  await writeJsonl(oldFile, [
    { type: "session", id: "pi-old-1", timestamp: "2026-11-30T10:00:00.000Z", cwd: projectA },
    { type: "message", timestamp: "2026-11-30T10:01:00.000Z", message: { role: "user", content: "Old task" } }
  ]);
  await writeJsonl(otherFile, [
    { type: "session", id: "pi-other-1", timestamp: "2026-11-30T10:02:00.000Z", cwd: projectB },
    { type: "message", timestamp: "2026-11-30T10:03:00.000Z", message: { role: "user", content: "Other task" } }
  ]);

  await syncAgentSessions(opts);

  // 1. Archive a single session -> hidden from Recent Sessions, shown in Archived & Manager(archived)
  await archiveSessionsInCatalog(dbPath, [{ provider: "pi", id: "pi-other-1" }]);
  let recent = await queryRecentSessionsPage(dbPath, { limit: 50 });
  assert.deepEqual(recent.sessions.map((s) => s.id), ["pi-old-1"]);
  const standalone = await queryStandaloneArchivedSessionsPage(dbPath, { limit: 50 });
  assert.deepEqual(standalone.sessions.map((s) => s.id), ["pi-other-1"]);
  assert.equal(standalone.sessions[0].panelArchived, true);

  // Restore single session
  await unarchiveSessionsInCatalog(dbPath, [{ provider: "pi", id: "pi-other-1" }]);
  recent = await queryRecentSessionsPage(dbPath, { limit: 50 });
  assert.equal(recent.total, 2);

  // 2. Archive project A -> project A & its session disappear from active lists and Recent Sessions
  const archivedProj = await archiveProjectInCatalog(dbPath, projectA);
  assert.equal(archivedProj.archivedSessions, 1);

  recent = await queryRecentSessionsPage(dbPath, { limit: 50 });
  assert.deepEqual(recent.sessions.map((s) => s.id), ["pi-other-1"]);

  const activeGroups = await queryProjectGroupSummaries(dbPath);
  assert.equal(activeGroups.some((g) => g.projectId === archivedProj.projectId), false);

  const archivedProjects = await queryArchivedProjects(dbPath);
  assert.equal(archivedProjects.length, 1);
  assert.equal(archivedProjects[0].projectId, archivedProj.projectId);
  assert.equal(archivedProjects[0].sessionCount, 1);

  const archivedProjSessions = await queryArchivedProjectSessionsPage(dbPath, {
    projectPath: projectA,
    projectId: archivedProj.projectId,
    limit: 50
  });
  assert.deepEqual(archivedProjSessions.sessions.map((s) => s.id), ["pi-old-1"]);

  // 3. Create a brand-new session in archived project A's directory -> sync auto-unarchives project A,
  //    shows new session in Recent Sessions, keeps old session archived, and keeps native files on disk.
  const newFile = join(opts.piHome, "sessions", "2026-11-30_new.jsonl");
  await writeJsonl(newFile, [
    { type: "session", id: "pi-new-2", timestamp: "2026-11-30T11:00:00.000Z", cwd: projectA },
    { type: "message", timestamp: "2026-11-30T11:01:00.000Z", message: { role: "user", content: "New task" } }
  ]);
  await syncAgentSessions(opts);

  const groupsAfterNew = await queryProjectGroupSummaries(dbPath);
  const unarchivedGroup = groupsAfterNew.find((g) => g.projectId === archivedProj.projectId);
  assert.ok(unarchivedGroup, "project A should auto-unarchive");
  assert.equal(unarchivedGroup.sessionCount, 1);
  assert.equal((await queryArchivedProjects(dbPath)).length, 0);

  recent = await queryRecentSessionsPage(dbPath, { limit: 50 });
  assert.deepEqual(recent.sessions.map((s) => s.id), ["pi-new-2", "pi-other-1"]);

  const standaloneAfterNew = await queryStandaloneArchivedSessionsPage(dbPath, { limit: 50 });
  assert.deepEqual(standaloneAfterNew.sessions.map((s) => s.id), ["pi-old-1"]);

  const managerArchived = await queryFilteredSessionsPage(dbPath, { archiveScope: "archived", limit: 50 });
  assert.deepEqual(managerArchived.sessions.map((s) => s.id), ["pi-old-1"]);
  const managerStats = await queryManagerStats(dbPath, "active");
  assert.equal(managerStats.total, 2);
  assert.equal(managerStats.archivedTotal, 1);

  // 4. Native session files must never be deleted
  await access(oldFile);
  await access(otherFile);
  await access(newFile);

  // 5. Manual unarchive of a re-archived project restores both project and its archived sessions
  await archiveProjectInCatalog(dbPath, projectA);
  await unarchiveProjectInCatalog(dbPath, archivedProj.projectId);
  recent = await queryRecentSessionsPage(dbPath, { limit: 50 });
  assert.equal(recent.total, 3);

  console.log("archive-catalog.test.mjs: all assertions passed");
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
