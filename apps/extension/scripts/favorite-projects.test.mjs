#!/usr/bin/env node

import assert from "node:assert/strict";
import Module from "node:module";
import path from "node:path";
import test from "node:test";

const require = Module.createRequire(import.meta.url);
const { buildFavoriteProjectNodes } = require("../out/tree/favoriteProjectNodes.js");

const parentPath = path.join(path.sep, "tmp", "favorites-parent");
const childPath = path.join(parentPath, "packages", "child");

function makeSession(id, projectPath, updatedAt) {
  return {
    provider: "codex",
    id,
    title: id,
    projectPath,
    updatedAt
  };
}

function makeGroup(projectPath, sessions) {
  return { projectPath, sessions, favorited: true };
}

const exactFavorite = (group, favoritePath) => path.resolve(group.projectPath) === path.resolve(favoritePath);

test("parent-only favorite ignores child project groups and keeps a placeholder", () => {
  const rows = buildFavoriteProjectNodes(
    [parentPath],
    [makeGroup(childPath, [makeSession("child-session", childPath, 200)])],
    exactFavorite
  );

  assert.equal(rows.length, 1);
  assert.equal(rows[0].projectPath, parentPath);
  assert.deepEqual(rows[0].sessions, []);
  assert.equal(rows[0].childProjects?.length ?? 0, 0);
});

test("parent-only favorite keeps only the parent's own sessions", () => {
  const rows = buildFavoriteProjectNodes(
    [parentPath],
    [
      makeGroup(parentPath, [makeSession("parent-session", parentPath, 100)]),
      makeGroup(childPath, [makeSession("child-session", childPath, 200)])
    ],
    exactFavorite
  );

  assert.equal(rows.length, 1);
  assert.equal(rows[0].projectPath, parentPath);
  assert.deepEqual(
    rows[0].sessions.map((session) => session.id),
    ["parent-session"]
  );
  assert.equal(rows[0].childProjects?.length ?? 0, 0);
});

test("favorited parent and child render flat in favorite order", () => {
  const rows = buildFavoriteProjectNodes(
    [childPath, parentPath],
    [
      makeGroup(parentPath, [makeSession("parent-session", parentPath, 100)]),
      makeGroup(childPath, [makeSession("child-session", childPath, 200)])
    ],
    exactFavorite
  );

  assert.deepEqual(
    rows.map((row) => row.projectPath),
    [childPath, parentPath]
  );
  assert.ok(rows.every((row) => (row.childProjects?.length ?? 0) === 0));
});
