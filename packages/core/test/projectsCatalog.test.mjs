import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ensureExtensionCatalogSchema,
  ensureProjectForPath,
  archiveProjectInCatalog,
  unarchiveProjectInCatalog,
  archiveSessionsInCatalog,
  unarchiveSessionInCatalog,
  queryCatalogSessions,
  setProjectKeptVisibleInCatalog,
  listProjects,
  loadProjectAliasesMap,
  reconcileProjectsFromSessions,
  runSqlite,
  runSqliteJson,
  setProjectAliasInCatalog,
  setProjectLocalPath,
  setProjectPinnedInCatalog,
  mergeProjectsInCatalog,
  moveSessionToProjectInCatalog,
  splitProjectPathInCatalog,
  isForeignUserPath,
  toPortableKey
} from "../dist/index.js";

test("toPortableKey maps foreign user homes to ~/…", () => {
  const home = os.homedir();
  const foreign = path.join(path.dirname(home), "other-user", "work", "panel");
  assert.equal(toPortableKey(foreign), "~/work/panel");
  assert.equal(toPortableKey(path.join(home, "work", "panel")), "~/work/panel");
});

test("projects reconcile merges paths by portable key and hide cascades sessions", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-projects-"));
  const dbPath = path.join(panelHome, "catalog.db");
  const home = os.homedir();
  const pathA = path.join(path.dirname(home), "lucas", "demo-proj");
  const pathB = path.join(home, "demo-proj");

  try {
    await ensureExtensionCatalogSchema(dbPath);
    const now = Date.now();
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden)
       VALUES
         ('codex', 's-a', 'A session', '${pathA.replaceAll("'", "''")}', ${now}, 0, 0),
         ('codex', 's-b', 'B session', '${pathB.replaceAll("'", "''")}', ${now}, 0, 0);`
    );

    const result = await reconcileProjectsFromSessions(dbPath);
    assert.ok(result.projectCount >= 1);

    const projects = await listProjects(dbPath);
    const merged = projects.filter((p) => p.portableKey === "~/demo-proj");
    assert.equal(merged.length, 1, "lucas/john-style paths should merge into one project");
    assert.equal(merged[0].sessionCount, 2);

    await setProjectAliasInCatalog(dbPath, pathB, "Demo");
    const aliases = await loadProjectAliasesMap(dbPath);
    assert.equal(aliases[pathB] || aliases[toPortableKey(pathB)], "Demo");

    // Clearing alias keeps the project row
    await setProjectAliasInCatalog(dbPath, pathB, "");
    const stillThere = await listProjects(dbPath);
    assert.ok(stillThere.some((p) => p.projectId === merged[0].projectId));

    await setProjectAliasInCatalog(dbPath, pathB, "Demo");
    const hide = await archiveProjectInCatalog(dbPath, merged[0].projectId);
    assert.ok(hide.archivedSessions >= 2);

    const afterHide = await listProjects(dbPath);
    assert.ok(!afterHide.some((p) => p.projectId === merged[0].projectId));

    const visible = await runSqlite(
      dbPath,
      `SELECT COUNT(*) AS c FROM sessions WHERE hidden = 0;`
    );
    // runSqlite returns text; use listProjects session counts via sql json
    const { runSqliteJson } = await import("../dist/index.js");
    const counts = await runSqliteJson(dbPath, `SELECT COUNT(*) AS c FROM sessions WHERE hidden = 0;`);
    assert.equal(Number(counts[0].c), 0);
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});

test("project visibility marker and unhide restore an empty or hidden project", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-project-visible-"));
  const dbPath = path.join(panelHome, "catalog.db");
  const projectPath = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-open-project-"));
  try {
    await ensureExtensionCatalogSchema(dbPath);
    const projectId = await ensureProjectForPath(dbPath, projectPath);
    assert.equal(await ensureProjectForPath(dbPath, projectPath), projectId);

    await setProjectKeptVisibleInCatalog(dbPath, projectId, true);
    const kept = (await listProjects(dbPath)).find((project) => project.projectId === projectId);
    assert.equal(kept?.keptVisible, true);

    await runSqlite(
      dbPath,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden, project_id)
       VALUES ('codex', 'restore-1', 'Restore', '${projectPath.replaceAll("'", "''")}', ${Date.now()}, 0, 0, '${projectId}');`
    );
    await archiveProjectInCatalog(dbPath, projectId);
    assert.ok(!(await listProjects(dbPath)).some((project) => project.projectId === projectId));

    const restored = await unarchiveProjectInCatalog(dbPath, projectId);
    assert.equal(restored.projectId, projectId);
    assert.ok(restored.unarchivedSessions >= 1);
    const visible = (await listProjects(dbPath)).find((project) => project.projectId === projectId);
    assert.equal(visible?.keptVisible, true);
    assert.equal(visible?.sessionCount, 1);
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
    await fs.rm(projectPath, { recursive: true, force: true });
  }
});

test("isForeignUserPath detects other user home paths", () => {
  const home = os.homedir();
  assert.equal(isForeignUserPath(path.join(home, "app")), false);
  const foreign = path.join(path.dirname(home), "other-user", "app");
  assert.equal(isForeignUserPath(foreign), true);
});

test("mergeProjectsInCatalog reassigns sessions and removes source", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-merge-"));
  const dbPath = path.join(panelHome, "catalog.db");
  const pathA = path.join(os.homedir(), "merge-a");
  const pathB = path.join(os.homedir(), "merge-b");
  try {
    await ensureExtensionCatalogSchema(dbPath);
    const now = Date.now();
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden)
       VALUES
         ('codex', 'm-a', 'A', '${pathA.replaceAll("'", "''")}', ${now}, 0, 0),
         ('codex', 'm-b', 'B', '${pathB.replaceAll("'", "''")}', ${now}, 0, 0);`
    );
    await reconcileProjectsFromSessions(dbPath);
    const projects = await listProjects(dbPath);
    const a = projects.find((p) => p.portableKey === toPortableKey(pathA));
    const b = projects.find((p) => p.portableKey === toPortableKey(pathB));
    assert.ok(a && b && a.projectId !== b.projectId);
    const result = await mergeProjectsInCatalog(dbPath, a.projectId, b.projectId);
    assert.equal(result.targetProjectId, b.projectId);
    assert.ok(result.mergedSessions >= 1);
    const after = await listProjects(dbPath);
    assert.ok(!after.some((p) => p.projectId === a.projectId));
    assert.ok(after.some((p) => p.projectId === b.projectId));
    const { runSqliteJson } = await import("../dist/index.js");
    const linked = await runSqliteJson(
      dbPath,
      `SELECT COUNT(*) AS c FROM sessions WHERE project_id = '${b.projectId}';`
    );
    assert.equal(Number(linked[0].c), 2);
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});

test("merge survives reconcile: merged sessions stay in target, source not re-created", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-merge-reconcile-"));
  const dbPath = path.join(panelHome, "catalog.db");
  const pathA = path.join(os.homedir(), "merge-a");
  const pathB = path.join(os.homedir(), "merge-b");
  try {
    await ensureExtensionCatalogSchema(dbPath);
    const now = Date.now();
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden)
       VALUES
         ('codex', 'm-a', 'A', '${pathA.replaceAll("'", "''")}', ${now}, 0, 0),
         ('codex', 'm-b', 'B', '${pathB.replaceAll("'", "''")}', ${now}, 0, 0);`
    );
    await reconcileProjectsFromSessions(dbPath);
    const projects = await listProjects(dbPath);
    const a = projects.find((p) => p.portableKey === toPortableKey(pathA));
    const b = projects.find((p) => p.portableKey === toPortableKey(pathB));
    assert.ok(a && b && a.projectId !== b.projectId);

    await mergeProjectsInCatalog(dbPath, a.projectId, b.projectId);

    // Periodic session sync re-runs reconcile. The absorbed source path is now
    // a local path of the target, so it must resolve back to the target instead
    // of re-creating the merged-away project and pulling sessions back out.
    await reconcileProjectsFromSessions(dbPath);
    const after = await listProjects(dbPath);
    assert.ok(!after.some((p) => p.portableKey === toPortableKey(pathA)), "source project must not be re-created");
    assert.ok(after.some((p) => p.projectId === b.projectId));
    const { runSqliteJson } = await import("../dist/index.js");
    const linked = await runSqliteJson(
      dbPath,
      `SELECT COUNT(*) AS c FROM sessions WHERE project_id = '${b.projectId}';`
    );
    assert.equal(Number(linked[0].c), 2, "merged sessions must stay in target after reconcile");
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});

test("chained merges keep every absorbed session in the final target", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-chain-"));
  const dbPath = path.join(panelHome, "catalog.db");
  const pathA = path.join(os.homedir(), "chain-a");
  const pathB = path.join(os.homedir(), "chain-b");
  const pathC = path.join(os.homedir(), "chain-c");
  try {
    await ensureExtensionCatalogSchema(dbPath);
    const now = Date.now();
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden)
       VALUES
         ('codex', 'c-a', 'A', '${pathA.replaceAll("'", "''")}', ${now}, 0, 0),
         ('codex', 'c-b', 'B', '${pathB.replaceAll("'", "''")}', ${now}, 0, 0),
         ('codex', 'c-c', 'C', '${pathC.replaceAll("'", "''")}', ${now}, 0, 0);`
    );
    await reconcileProjectsFromSessions(dbPath);
    const projects = await listProjects(dbPath);
    const a = projects.find((p) => p.portableKey === toPortableKey(pathA));
    const b = projects.find((p) => p.portableKey === toPortableKey(pathB));
    const c = projects.find((p) => p.portableKey === toPortableKey(pathC));
    assert.ok(a && b && c);

    // Two merges into the same target: the second must not clobber the first.
    await mergeProjectsInCatalog(dbPath, a.projectId, b.projectId);
    await mergeProjectsInCatalog(dbPath, c.projectId, b.projectId);
    await reconcileProjectsFromSessions(dbPath);

    const after = await listProjects(dbPath);
    assert.ok(!after.some((p) => p.portableKey === toPortableKey(pathA)), "first source must not be re-created");
    assert.ok(!after.some((p) => p.portableKey === toPortableKey(pathC)), "second source must not be re-created");
    const { runSqliteJson } = await import("../dist/index.js");
    const linked = await runSqliteJson(
      dbPath,
      `SELECT COUNT(*) AS c FROM sessions WHERE project_id = '${b.projectId}';`
    );
    assert.equal(Number(linked[0].c), 3, "all sessions must stay in the final target after reconcile");
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});

test("merge + setLocalPath survives reconcile without absorbing subpath as cwd", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-merge-setlocal-"));
  const dbPath = path.join(panelHome, "catalog.db");
  // Real dirs under home so isDirectory checks pass for listProjects resolution.
  const rootDir = await fs.mkdtemp(path.join(os.homedir(), "arp-merge-root-"));
  const coreDir = await fs.mkdtemp(path.join(os.homedir(), "arp-merge-core-"));
  try {
    await ensureExtensionCatalogSchema(dbPath);
    const now = Date.now();
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden)
       VALUES
         ('codex', 'msl-root', 'Root', '${rootDir.replaceAll("'", "''")}', ${now}, 0, 0),
         ('codex', 'msl-core', 'Core', '${coreDir.replaceAll("'", "''")}', ${now}, 0, 0);`
    );
    await reconcileProjectsFromSessions(dbPath);
    const projects = await listProjects(dbPath);
    const root = projects.find((p) => p.portableKey === toPortableKey(rootDir));
    const core = projects.find((p) => p.portableKey === toPortableKey(coreDir));
    assert.ok(root && core && root.projectId !== core.projectId);

    await mergeProjectsInCatalog(dbPath, core.projectId, root.projectId);
    await setProjectLocalPath(dbPath, root.projectId, rootDir);

    // Periodic sync re-runs reconcile; absorbed core path must not clobber local cwd.
    await reconcileProjectsFromSessions(dbPath);
    const after = await listProjects(dbPath);
    const target = after.find((p) => p.projectId === root.projectId);
    assert.ok(target);
    assert.equal(path.resolve(target.localPath || ""), path.resolve(rootDir));
    assert.equal(target.pathMissing, false);
    assert.ok(!after.some((p) => p.portableKey === toPortableKey(coreDir)), "source must stay merged away");

    const { runSqliteJson } = await import("../dist/index.js");
    const linked = await runSqliteJson(
      dbPath,
      `SELECT COUNT(*) AS c FROM sessions WHERE project_id = '${root.projectId}';`
    );
    assert.equal(Number(linked[0].c), 2);
    const local = await runSqliteJson(
      dbPath,
      `SELECT absolute_path FROM project_local_paths WHERE project_id = '${root.projectId}';`
    );
    assert.equal(path.resolve(local[0].absolute_path), path.resolve(rootDir));
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
    await fs.rm(rootDir, { recursive: true, force: true });
    await fs.rm(coreDir, { recursive: true, force: true });
  }
});

test("merge alone keeps target local path (absorbed path does not overwrite)", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-merge-keep-local-"));
  const dbPath = path.join(panelHome, "catalog.db");
  const rootDir = await fs.mkdtemp(path.join(os.homedir(), "arp-keep-root-"));
  const coreDir = await fs.mkdtemp(path.join(os.homedir(), "arp-keep-core-"));
  try {
    await ensureExtensionCatalogSchema(dbPath);
    const now = Date.now();
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden)
       VALUES
         ('codex', 'mk-root', 'Root', '${rootDir.replaceAll("'", "''")}', ${now}, 0, 0),
         ('codex', 'mk-core', 'Core', '${coreDir.replaceAll("'", "''")}', ${now}, 0, 0);`
    );
    await reconcileProjectsFromSessions(dbPath);
    const projects = await listProjects(dbPath);
    const root = projects.find((p) => p.portableKey === toPortableKey(rootDir));
    const core = projects.find((p) => p.portableKey === toPortableKey(coreDir));
    assert.ok(root && core);

    await mergeProjectsInCatalog(dbPath, core.projectId, root.projectId);
    await reconcileProjectsFromSessions(dbPath);

    const after = await listProjects(dbPath);
    const target = after.find((p) => p.projectId === root.projectId);
    assert.ok(target);
    assert.equal(path.resolve(target.localPath || ""), path.resolve(rootDir));
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
    await fs.rm(rootDir, { recursive: true, force: true });
    await fs.rm(coreDir, { recursive: true, force: true });
  }
});

test("splitProjectPathInCatalog peels a different portable key path", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-split-"));
  const dbPath = path.join(panelHome, "catalog.db");
  const pathA = path.join(os.homedir(), "split-a");
  const pathB = path.join(os.homedir(), "split-b");
  try {
    await ensureExtensionCatalogSchema(dbPath);
    const now = Date.now();
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden)
       VALUES
         ('codex', 'sp-a', 'A', '${pathA.replaceAll("'", "''")}', ${now}, 0, 0),
         ('codex', 'sp-b', 'B', '${pathB.replaceAll("'", "''")}', ${now}, 0, 0);`
    );
    await reconcileProjectsFromSessions(dbPath);
    let projects = await listProjects(dbPath);
    const a = projects.find((p) => p.portableKey === toPortableKey(pathA));
    const b = projects.find((p) => p.portableKey === toPortableKey(pathB));
    assert.ok(a && b);
    await mergeProjectsInCatalog(dbPath, a.projectId, b.projectId);
    const split = await splitProjectPathInCatalog(dbPath, b.projectId, pathA);
    assert.ok(split.movedSessions >= 1);
    assert.notEqual(split.projectId, b.projectId);
    projects = await listProjects(dbPath);
    assert.ok(projects.some((p) => p.projectId === split.projectId));
    assert.ok(projects.some((p) => p.projectId === b.projectId));
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});

test("listProjects recovers when machine local_paths row is stale", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-stale-local-"));
  const dbPath = path.join(panelHome, "catalog.db");
  const realDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-real-proj-"));
  try {
    await ensureExtensionCatalogSchema(dbPath);
    const projectId = await ensureProjectForPath(dbPath, realDir);
    // Overwrite this machine's local path with a non-existent directory
    const { getMachineId } = await import("../dist/index.js");
    const machineId = await getMachineId();
    const ghost = path.join(os.tmpdir(), `ghost-missing-${Date.now()}`);
    await runSqlite(
      dbPath,
      `INSERT INTO project_local_paths (project_id, machine_id, absolute_path, updated_at_ms)
       VALUES ('${projectId}', '${machineId}', '${ghost.replaceAll("'", "''")}', ${Date.now()})
       ON CONFLICT(project_id, machine_id) DO UPDATE SET
         absolute_path = excluded.absolute_path,
         updated_at_ms = excluded.updated_at_ms;`
    );
    // Also set portable_key so expandPortableKey won't match tmp dir — use abs: key via raw update
    // ensureProjectForPath used abs or home path; for tmp paths portable is often abs:...
    const projects = await listProjects(dbPath);
    const row = projects.find((p) => p.projectId === projectId);
    assert.ok(row);
    // Real directory must be recovered via session path or rehome of stored paths —
    // we need a session pointing at realDir for session-path fallback.
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden, project_id)
       VALUES ('codex', 'stale-1', 'S', '${realDir.replaceAll("'", "''")}', ${Date.now()}, 0, 0, '${projectId}');`
    );
    const after = await listProjects(dbPath);
    const fixed = after.find((p) => p.projectId === projectId);
    assert.ok(fixed);
    assert.equal(fixed.pathMissing, false);
    assert.equal(path.resolve(fixed.localPath || ""), path.resolve(realDir));
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
    await fs.rm(realDir, { recursive: true, force: true });
  }
});

test("project pin and local path binding persist on catalog projects", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-projects-pin-"));
  const dbPath = path.join(panelHome, "catalog.db");
  const homePath = path.join(os.homedir(), "pin-app");
  try {
    await ensureExtensionCatalogSchema(dbPath);
    const projectId = await ensureProjectForPath(dbPath, homePath);
    await setProjectPinnedInCatalog(dbPath, projectId, true);
    const otherDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-bind-"));
    await setProjectLocalPath(dbPath, projectId, otherDir);
    const projects = await listProjects(dbPath);
    const row = projects.find((p) => p.projectId === projectId);
    assert.ok(row);
    assert.equal(row.pinned, true);
    assert.equal(row.localPath, path.resolve(otherDir));
    assert.equal(row.pathMissing, false);
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});

test("legacy projects(project_path) table migrates to project_id schema", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-projects-legacy-"));
  const dbPath = path.join(panelHome, "catalog.db");
  try {
    await runSqlite(
      dbPath,
      `CREATE TABLE projects (
         project_path TEXT PRIMARY KEY,
         alias TEXT NOT NULL,
         updated_at_ms INTEGER NOT NULL
       );
       CREATE TABLE sessions (
         provider TEXT NOT NULL,
         agent_session_id TEXT NOT NULL,
         title TEXT NOT NULL,
         project_path TEXT NOT NULL,
         updated_at_ms INTEGER NOT NULL,
         archived INTEGER NOT NULL DEFAULT 0,
         hidden INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (provider, agent_session_id)
       );`
    );
    const homePath = path.join(os.homedir(), "legacy-app");
    await runSqlite(
      dbPath,
      `INSERT INTO projects (project_path, alias, updated_at_ms)
       VALUES ('${homePath.replaceAll("'", "''")}', 'Legacy', ${Date.now()});
       INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden)
       VALUES ('codex', 'legacy-1', 'L', '${homePath.replaceAll("'", "''")}', ${Date.now()}, 0, 0);`
    );

    await ensureExtensionCatalogSchema(dbPath);
    await reconcileProjectsFromSessions(dbPath);
    const projects = await listProjects(dbPath);
    assert.ok(projects.some((p) => p.alias === "Legacy" || p.portableKey === toPortableKey(homePath)));
    const id = await ensureProjectForPath(dbPath, homePath);
    assert.ok(id);
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});

test("moveSessionToProjectInCatalog reassigns path and keeps native path", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-move-override-"));
  const dbPath = path.join(panelHome, "catalog.db");
  try {
    await ensureExtensionCatalogSchema(dbPath);
    const source = path.join(os.tmpdir(), "move-source");
    const target = path.join(os.tmpdir(), "move-target");
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden)
       VALUES ('codex', 'move-1', 'Move me', '${source.replaceAll("'", "''")}', ${Date.now()}, 0, 0);`
    );
    await reconcileProjectsFromSessions(dbPath);
    const result = await moveSessionToProjectInCatalog(dbPath, "codex", "move-1", target);
    assert.equal(result.moved, true);
    assert.equal(result.newPath, path.resolve(target));
    const { runSqliteJson } = await import("../dist/index.js");
    const rows = await runSqliteJson(
      dbPath,
      "SELECT project_path, native_project_path FROM sessions WHERE provider='codex' AND agent_session_id='move-1';"
    );
    assert.equal(rows[0].project_path, path.resolve(target));
    // Idempotent backfill gave the raw-inserted row a native path equal to its
    // original project_path; move leaves native untouched (sync converges later).
    assert.equal(rows[0].native_project_path, path.resolve(source));
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});

test("archived project auto-unarchives on new session in same directory while keeping old sessions archived", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-auto-unarchive-"));
  const dbPath = path.join(panelHome, "catalog.db");
  const projectDir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-arch-dir-"));
  try {
    await ensureExtensionCatalogSchema(dbPath);
    const now = Date.now();
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden)
       VALUES ('codex', 'old-1', 'Old Session', '${projectDir.replaceAll("'", "''")}', ${now - 10_000}, 0, 0);`
    );
    await reconcileProjectsFromSessions(dbPath);

    const archived = await archiveProjectInCatalog(dbPath, projectDir);
    assert.equal(archived.archivedSessions, 1);
    assert.equal((await listProjects(dbPath)).some((p) => p.projectId === archived.projectId), false);
    assert.equal((await queryCatalogSessions(dbPath)).total, 0);

    // Updating an existing archived session must NOT unarchive the project
    await runSqlite(
      dbPath,
      `UPDATE sessions SET updated_at_ms = ${now - 5_000} WHERE provider = 'codex' AND agent_session_id = 'old-1';`
    );
    await reconcileProjectsFromSessions(dbPath);
    assert.equal((await listProjects(dbPath)).some((p) => p.projectId === archived.projectId), false);

    // Creating a brand-new session in the same directory auto-unarchives the project
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden)
       VALUES ('claude', 'new-1', 'New Session', '${projectDir.replaceAll("'", "''")}', ${now}, 0, 0);`
    );
    await reconcileProjectsFromSessions(dbPath);

    const activeProjects = await listProjects(dbPath);
    const restoredProject = activeProjects.find((p) => p.projectId === archived.projectId);
    assert.ok(restoredProject, "project should auto-unarchive when a new session appears");
    assert.equal(restoredProject.archivedAtMs, null);
    assert.equal(restoredProject.sessionCount, 1, "only the new session should be active");

    const recent = await queryCatalogSessions(dbPath);
    assert.equal(recent.total, 1);
    assert.equal(recent.sessions[0].id, "new-1");

    const allIncludingArchived = await queryCatalogSessions(dbPath, { includeHidden: true });
    assert.equal(allIncludingArchived.total, 2, "old session must still exist and stay archived");
    const oldRow = allIncludingArchived.sessions.find((s) => s.id === "old-1");
    assert.equal(oldRow?.panelArchived, true);
    assert.ok(oldRow?.panelArchivedAtMs);

    // Unarchiving a single archived session restores it without touching unrelated archived sessions
    const restoredSingle = await unarchiveSessionInCatalog(dbPath, "codex", "old-1");
    assert.equal(restoredSingle, true);
    assert.equal((await queryCatalogSessions(dbPath)).total, 2);

    // Archiving a session sets panelArchivedAtMs and hides it from recent queries
    const archivedCount = await archiveSessionsInCatalog(dbPath, [{ provider: "claude", id: "new-1" }]);
    assert.equal(archivedCount, 1);
    const afterArchive = await queryCatalogSessions(dbPath);
    assert.equal(afterArchive.total, 1);
    assert.equal(afterArchive.sessions[0].id, "old-1");
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
    await fs.rm(projectDir, { recursive: true, force: true });
  }
});
