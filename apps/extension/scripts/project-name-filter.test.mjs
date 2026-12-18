#!/usr/bin/env node

import assert from "node:assert/strict";
import test from "node:test";
import {
  filterProjectNames,
  fuzzySubsequenceMatch,
  scoreProjectNameMatch
} from "../out/projects/projectNameFilter.js";

const project = (name, projectPath, sessionCount = 0) => ({ name, projectPath, sessionCount });
const names = (items) => items.map((item) => item.name);

test("fuzzySubsequenceMatch: empty query matches everything, substring wins, gaps score lower", () => {
  assert.equal(fuzzySubsequenceMatch("", "anything"), 1);
  assert.equal(fuzzySubsequenceMatch("repo", "my-repo"), 100);
  assert.equal(fuzzySubsequenceMatch("REPO", "my-Repo"), 100);
  assert.equal(fuzzySubsequenceMatch("mrp", "my-repo"), 1 + 1 + 1);
  assert.equal(fuzzySubsequenceMatch("reo", "my-repo"), 1 + 4 + 1);
  assert.equal(fuzzySubsequenceMatch("reo", "r-e-o"), 1 + 1 + 1);
  assert.equal(fuzzySubsequenceMatch("xyz", "my-repo"), 0);
});

test("scoreProjectNameMatch weights the display name above the path", () => {
  const alias = project("repo", "/work/vendor/repofoo", 0);
  assert.equal(scoreProjectNameMatch("repo", alias), 200);
  assert.equal(scoreProjectNameMatch("vendor", alias), 100);
});

test("filterProjectNames returns every match before any result cap", () => {
  const pool = [
    project("api-server", "/work/api-server", 3),
    project("web-client", "/work/web-client", 9),
    project("api-gateway", "/work/api-gateway", 5),
    project("docs", "/work/docs", 1)
  ];
  const matches = filterProjectNames("api", pool, (item) => item);
  assert.deepEqual(names(matches), ["api-gateway", "api-server"]);
  assert.equal(filterProjectNames("", pool, (item) => item).length, pool.length);
});

test("filterProjectNames tie-breaks on session count, then original order", () => {
  const pool = [
    project("alpha", "/work/alpha", 1),
    project("alpine", "/work/alpine", 7),
    project("alps", "/work/alps", 7)
  ];
  assert.deepEqual(names(filterProjectNames("alp", pool, (item) => item)), [
    "alpine",
    "alps",
    "alpha"
  ]);
});

test("filterProjectNames matches paths and aliases, case-insensitively", () => {
  const pool = [
    project("Release Tool", "/work/legacy/reltool", 0),
    project("other", "/work/RELEASE/other", 0)
  ];
  assert.deepEqual(names(filterProjectNames("reltool", pool, (item) => item)), ["Release Tool"]);
  assert.deepEqual(names(filterProjectNames("release", pool, (item) => item)), [
    "Release Tool",
    "other"
  ]);
});

test("filterProjectNames ignores whitespace-only queries and missing counts", () => {
  const pool = [{ name: "alpha", projectPath: "/work/alpha" }];
  assert.equal(filterProjectNames("   ", pool, (item) => item).length, 1);
  assert.deepEqual(names(filterProjectNames("alp", pool, (item) => item)), ["alpha"]);
});
