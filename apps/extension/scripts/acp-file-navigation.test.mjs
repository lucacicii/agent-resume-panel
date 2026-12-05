#!/usr/bin/env node

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const {
  parseFileReference,
  resolveTargetFilePath,
  isPathInWorkspace,
  extractToolCallLocationsFromInput
} = require(path.join(import.meta.dirname, "..", "out", "acp", "fileNavigation.js"));

test("parseFileReference handles file:// URIs with line ranges, spaces, and Windows paths", () => {
  assert.deepEqual(
    parseFileReference("file:///Users/lucas/my%20repo/src/app.ts#L10-L25"),
    {
      rawPath: "/Users/lucas/my repo/src/app.ts",
      line: 10,
      endLine: 25,
      column: undefined
    }
  );

  assert.deepEqual(
    parseFileReference("file:///Users/lucas/app.ts#L42C7"),
    {
      rawPath: "/Users/lucas/app.ts",
      line: 42,
      endLine: undefined,
      column: 7
    }
  );

  assert.deepEqual(
    parseFileReference("file:///C:/work/index.ts#L5"),
    {
      rawPath: "C:/work/index.ts",
      line: 5,
      endLine: undefined,
      column: undefined
    }
  );
});

test("parseFileReference handles colon, hash, paren, and home-dir paths", () => {
  assert.deepEqual(parseFileReference("src/acp/acpChatPanel.ts:728"), {
    rawPath: "src/acp/acpChatPanel.ts",
    line: 728,
    endLine: undefined,
    column: undefined
  });

  assert.deepEqual(parseFileReference("src/acp/acpChatPanel.ts:728:12"), {
    rawPath: "src/acp/acpChatPanel.ts",
    line: 728,
    endLine: undefined,
    column: 12
  });

  assert.deepEqual(parseFileReference("src/acp/acpChatPanel.ts:728-745"), {
    rawPath: "src/acp/acpChatPanel.ts",
    line: 728,
    endLine: 745,
    column: undefined
  });

  assert.deepEqual(parseFileReference("src/acp/acpChatPanel.ts(42,9)"), {
    rawPath: "src/acp/acpChatPanel.ts",
    line: 42,
    endLine: undefined,
    column: 9
  });

  assert.deepEqual(parseFileReference("~/notes/todo.md:3"), {
    rawPath: path.join(os.homedir(), "notes/todo.md"),
    line: 3,
    endLine: undefined,
    column: undefined
  });
});

test("parseFileReference rejects external URLs and pure hash anchors", () => {
  assert.equal(parseFileReference("https://example.com/foo.ts#L10"), null);
  assert.equal(parseFileReference("http://localhost:3000/app.ts"), null);
  assert.equal(parseFileReference("mailto:user@example.com"), null);
  assert.equal(parseFileReference("vscode://file/tmp/a.ts"), null);
  assert.equal(parseFileReference("#section-heading"), null);
  assert.equal(parseFileReference(""), null);
});

test("resolveTargetFilePath resolves against sessionCwd, workspaceRoots, and detects directories", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "acp-nav-test-"));
  try {
    const sessionDir = path.join(tmpRoot, "session-proj");
    const wsDir = path.join(tmpRoot, "ws-proj");
    const subDir = path.join(wsDir, "src");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });

    const sessionFile = path.join(sessionDir, "a.ts");
    const wsFile = path.join(subDir, "b.ts");
    fs.writeFileSync(sessionFile, "export const a = 1;\n");
    fs.writeFileSync(wsFile, "export const b = 2;\n");

    const foundInSession = resolveTargetFilePath("a.ts", {
      sessionCwd: sessionDir,
      workspaceRoots: [wsDir]
    });
    assert.deepEqual(foundInSession, { resolvedPath: sessionFile, isDirectory: false });

    const foundInWs = resolveTargetFilePath("src/b.ts", {
      sessionCwd: sessionDir,
      workspaceRoots: [wsDir]
    });
    assert.deepEqual(foundInWs, { resolvedPath: wsFile, isDirectory: false });

    const foundDir = resolveTargetFilePath("src", {
      sessionCwd: sessionDir,
      workspaceRoots: [wsDir]
    });
    assert.deepEqual(foundDir, { resolvedPath: subDir, isDirectory: true });

    const missing = resolveTargetFilePath("src/does-not-exist.ts", {
      sessionCwd: sessionDir,
      workspaceRoots: [wsDir]
    });
    assert.equal(missing, null);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("isPathInWorkspace distinguishes inside vs outside, sibling prefix traps, and symlinks", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "acp-ws-test-"));
  try {
    const proj = path.join(tmpRoot, "proj");
    const projSibling = path.join(tmpRoot, "proj-2");
    const linkToProj = path.join(tmpRoot, "proj-link");
    fs.mkdirSync(path.join(proj, "src"), { recursive: true });
    fs.mkdirSync(projSibling, { recursive: true });
    fs.symlinkSync(proj, linkToProj);

    const insideFile = path.join(proj, "src", "index.ts");
    const siblingFile = path.join(projSibling, "index.ts");
    const symlinkedInsideFile = path.join(linkToProj, "src", "index.ts");
    fs.writeFileSync(insideFile, "");
    fs.writeFileSync(siblingFile, "");

    assert.equal(isPathInWorkspace(insideFile, [proj]), true);
    assert.equal(isPathInWorkspace(proj, [proj]), true);
    assert.equal(isPathInWorkspace(symlinkedInsideFile, [proj]), true);
    assert.equal(isPathInWorkspace(siblingFile, [proj]), false);
    assert.equal(isPathInWorkspace(insideFile, []), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("extractToolCallLocationsFromInput extracts path and line from common tool input shapes", () => {
  assert.deepEqual(
    extractToolCallLocationsFromInput({ file_path: "/tmp/foo.ts", startLine: 18 }),
    [{ path: "/tmp/foo.ts", line: 18 }]
  );

  assert.deepEqual(
    extractToolCallLocationsFromInput(JSON.stringify({ TargetFile: "src/a.ts", line: 5 })),
    [{ path: "src/a.ts", line: 5 }]
  );

  assert.equal(extractToolCallLocationsFromInput({ command: "ls -la" }), undefined);
  assert.equal(extractToolCallLocationsFromInput(null), undefined);
});
