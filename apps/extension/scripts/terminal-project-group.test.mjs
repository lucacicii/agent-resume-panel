#!/usr/bin/env node

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const require = createRequire(import.meta.url);
const { ensureCatalogSchema } = require("../out/catalog/db.js");
const { runSqlite } = require("../out/history/sqlite.js");
const {
  explicitTerminalTransferGroupKey,
  matchTerminalProjectGroup,
  resolveTerminalProjectGroup
} = require("../out/terminal/terminalProjectGroup.js");
const { toPortableKey } = require("@agent-resume/core/extension");

const mainPath = "/tmp/agent-resume-terminal-group-main";
const nestedPath = `${mainPath}/nested`;
const legacyPath = `${mainPath}/legacy`;
const siblingPath = "/tmp/agent-resume-terminal-group-main2";

const tempDir = await mkdtemp(join(tmpdir(), "agent-resume-terminal-group-"));
const dbPath = join(tempDir, "catalog.db");

try {
  await ensureCatalogSchema(dbPath);
  await runSqlite(
    dbPath,
    `INSERT INTO projects (project_id, portable_key, alias, hidden, pinned, updated_at_ms, absorbed_keys) VALUES
      ('proj-main', '${toPortableKey(mainPath)}', 'Main', 0, 0, 1000, '${JSON.stringify([
        toPortableKey(legacyPath),
        toPortableKey(nestedPath)
      ])}'),
      ('proj-nested', '${toPortableKey(nestedPath)}', '', 0, 0, 1000, NULL),
      ('proj-sibling', '${toPortableKey(siblingPath)}', '', 0, 0, 1000, NULL);
     INSERT INTO project_local_paths (project_id, machine_id, absolute_path, updated_at_ms) VALUES
      ('proj-main', 'test-machine', '${mainPath}', 1000);`
  );

  const exact = await resolveTerminalProjectGroup(dbPath, mainPath);
  assert.equal(exact?.key, "id:proj-main");
  assert.equal(exact?.label, "agent-resume-terminal-group-main · Main");
  assert.equal(exact?.path, mainPath);

  const subdir = await resolveTerminalProjectGroup(dbPath, `${mainPath}/packages/app/src`);
  assert.equal(subdir?.key, "id:proj-main", "subdirectory belongs to the containing project");
  assert.equal(subdir?.label, "agent-resume-terminal-group-main · Main");

  const legacy = await resolveTerminalProjectGroup(dbPath, `${legacyPath}/src`);
  assert.equal(legacy?.key, "id:proj-main", "absorbed path resolves to surviving project");
  assert.equal(legacy?.label, "agent-resume-terminal-group-main · Main", "label uses the surviving project root");
  assert.equal(legacy?.path, mainPath);

  const nested = await resolveTerminalProjectGroup(dbPath, `${nestedPath}/src`);
  assert.equal(nested?.key, "id:proj-nested", "nested project wins over parent and absorbed path");
  assert.equal(nested?.label, "nested");

  const sibling = await resolveTerminalProjectGroup(dbPath, `${siblingPath}/src`);
  assert.equal(sibling?.key, "id:proj-sibling", "prefix without a path boundary does not match");
  assert.equal(sibling?.label, "agent-resume-terminal-group-main2");

  const unknown = await resolveTerminalProjectGroup(dbPath, "/tmp/agent-resume-terminal-group-unknown");
  assert.equal(unknown, undefined);

  const brokenDb = await resolveTerminalProjectGroup(join(tempDir, "missing.db"), mainPath);
  assert.equal(brokenDb, undefined, "unreadable catalog degrades to ungrouped");

  const matchedDirectly = matchTerminalProjectGroup(`${mainPath}/x`, [
    { projectId: "hidden", hidden: true, paths: [{ path: mainPath }] },
    { projectId: "visible", hidden: false, paths: [{ path: mainPath }] }
  ]);
  assert.equal(matchedDirectly?.key, "id:visible", "visible project wins an equal-length tie");

  const sidebarNode = { kind: "project", projectPath: mainPath, groupKey: "favorite:legacy" };
  assert.equal(
    explicitTerminalTransferGroupKey(sidebarNode),
    undefined,
    "sidebar groupKey prefixes are not terminal group keys"
  );
  const sidebarGroup = await resolveTerminalProjectGroup(dbPath, sidebarNode.projectPath);
  assert.equal(
    sidebarGroup?.key,
    "id:proj-main",
    "sidebar node path resolves to the terminal group key despite its groupKey prefix"
  );
  assert.equal(
    explicitTerminalTransferGroupKey({
      kind: "project",
      projectPath: mainPath,
      groupKey: "current:other",
      terminalGroupKey: "id:proj-main"
    }),
    "id:proj-main",
    "terminal synthetic nodes use their dedicated terminalGroupKey"
  );

  console.log("terminal-project-group.test.mjs: all assertions passed");
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
