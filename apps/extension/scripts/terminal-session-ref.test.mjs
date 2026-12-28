#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Module, { createRequire } from "node:module";

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") {
    return { env: { language: "en" }, workspace: { getConfiguration: () => ({ get: (_k, d) => d }) } };
  }
  return origLoad.call(this, request, parent, isMain);
};

const require = createRequire(import.meta.url);
const { providerRegistry } = require("@agent-resume/core/extension");
const { ensureCatalogSchema } = require("../out/catalog/db.js");
const { runSqlite } = require("../out/history/sqlite.js");
const { loadSessionPreview } = require("../out/history/preview/index.js");
const {
  collectClaimedHerdrSessionKeys,
  extractHerdrTitleLookupKey,
  parseLocalTerminalSessionRef,
  resolveHerdrTerminalSessionRef
} = require("../out/terminal/terminalSessionRef.js");

test("parseLocalTerminalSessionRef matches resumed session keys and rejects shells or new sessions", () => {
  assert.deepEqual(parseLocalTerminalSessionRef("codex:abc-123", "codex"), {
    provider: "codex",
    id: "abc-123"
  });
  assert.deepEqual(parseLocalTerminalSessionRef("claude:part1:part2", "claude"), {
    provider: "claude",
    id: "part1:part2"
  });
  assert.equal(parseLocalTerminalSessionRef("new:codex:m1:1", "codex"), undefined);
  assert.equal(parseLocalTerminalSessionRef("shell:1"), undefined);
  assert.equal(parseLocalTerminalSessionRef("codex:   ", "codex"), undefined);
  assert.equal(parseLocalTerminalSessionRef("unknown:abc", "unknown"), undefined);
});

test("resolveHerdrTerminalSessionRef prefers live running session over stale alma.session label", () => {
  const term = {
    address: "term-1",
    labels: { "alma.session": "codex:stale-id" },
    status: { app: "codex" }
  };
  assert.deepEqual(
    resolveHerdrTerminalSessionRef(term, (_t, provider) =>
      provider === "codex" ? "live-id" : undefined
    ),
    { provider: "codex", id: "live-id" }
  );
  assert.deepEqual(
    resolveHerdrTerminalSessionRef(term, () => undefined),
    { provider: "codex", id: "stale-id" }
  );
});

test("resolveHerdrTerminalSessionRef extracts argv resume ids and handles unlinked/plain terminals", () => {
  assert.deepEqual(
    resolveHerdrTerminalSessionRef({
      address: "term-2",
      argv: ["claude", "--resume", "sess-42"]
    }),
    { provider: "claude", id: "sess-42" }
  );
  assert.equal(
    resolveHerdrTerminalSessionRef({
      address: "term-3",
      labels: { "alma.session.unlinked": "1" },
      argv: ["claude", "--resume", "sess-42"]
    }),
    undefined
  );
  assert.equal(
    resolveHerdrTerminalSessionRef({
      address: "term-4",
      argv: ["zsh"]
    }),
    undefined
  );
  assert.equal(resolveHerdrTerminalSessionRef(undefined), undefined);
});

test("resolveHerdrTerminalSessionRef requires exact title match, skips claimed sessions, and allows 4-char CJK titles", () => {
  const agyTerm = {
    address: "t1vw",
    title: "",
    argv: ["sh", "-c", "agy"],
    cwd: "/tmp/agent-resume-panel",
    labels: {},
    status: {
      app: "antigravity",
      state: "working",
      title: "Plan WebGPU WebView cross-page text selection"
    },
    foreground: { pid: 1, name: "agy", argv: ["agy"], cwd: "/tmp/agent-resume-panel" }
  };
  const candidates = [
    {
      provider: "agy",
      id: "old-id",
      title: "Plan WebGPU WebView cross-page text selection",
      projectPath: "/tmp/other-repo",
      updatedAt: 999
    },
    {
      provider: "agy",
      id: "match-partial",
      title: "Plan WebGPU WebView",
      projectPath: "/tmp/agent-resume-panel",
      updatedAt: 5000
    },
    {
      provider: "agy",
      id: "match-exact",
      title: "Plan WebGPU WebView cross-page text selection",
      projectPath: "/tmp/agent-resume-panel",
      updatedAt: 1000
    }
  ];
  // Partial substring title alone must never bind silently.
  assert.equal(
    resolveHerdrTerminalSessionRef(agyTerm, undefined, [candidates[1]]),
    undefined
  );
  // Exact match beats newer partial matches.
  assert.deepEqual(resolveHerdrTerminalSessionRef(agyTerm, undefined, candidates), {
    provider: "agy",
    id: "match-exact"
  });
  // Subdirectory cwd does not match a session recorded at the parent directory
  // (keeps monorepo root vs subproject strictly isolated).
  assert.equal(
    resolveHerdrTerminalSessionRef(
      {
        ...agyTerm,
        cwd: "/tmp/agent-resume-panel/apps/extension",
        foreground: { pid: 1, name: "agy", argv: ["agy"], cwd: "/tmp/agent-resume-panel/apps/extension" }
      },
      undefined,
      candidates
    ),
    undefined
  );
  // Session already claimed by another live terminal is excluded.
  const claimed = collectClaimedHerdrSessionKeys(
    [
      {
        address: "t-other",
        state: "live",
        labels: { "alma.session": "agy:id:match-exact" }
      }
    ],
    "t1vw"
  );
  assert.equal(
    resolveHerdrTerminalSessionRef(agyTerm, undefined, candidates, claimed),
    undefined
  );
  // nativeTitle matches when user_title overrides session.title.
  assert.deepEqual(
    resolveHerdrTerminalSessionRef(agyTerm, undefined, [
      {
        provider: "agy",
        id: "renamed-agy",
        title: "WebGPU Terminal: Enhance cross-page selection and preview",
        nativeTitle: "Plan WebGPU WebView cross-page text selection",
        projectPath: "/tmp/agent-resume-panel",
        updatedAt: 3000
      }
    ]),
    { provider: "agy", id: "renamed-agy" }
  );
  // 4-char exact CJK title matches; slash command title is rejected.
  const cjkTerm = {
    ...agyTerm,
    status: { app: "antigravity", state: "working", title: "运单分析" }
  };
  assert.deepEqual(
    resolveHerdrTerminalSessionRef(cjkTerm, undefined, [
      {
        provider: "agy",
        id: "cjk-1",
        title: "运单分析",
        projectPath: "/tmp/agent-resume-panel",
        updatedAt: 1000
      }
    ]),
    { provider: "agy", id: "cjk-1" }
  );
  assert.equal(
    extractHerdrTitleLookupKey({
      ...agyTerm,
      status: { app: "antigravity", state: "working", title: "/settings" }
    }),
    undefined
  );
  // Real titles starting with a path or slash-skill + description are allowed.
  assert.deepEqual(
    extractHerdrTitleLookupKey({
      ...agyTerm,
      status: { app: "antigravity", state: "working", title: "/skill 需求说明" }
    }),
    {
      provider: "agy",
      title: "/skill 需求说明",
      dirs: ["/tmp/agent-resume-panel"]
    }
  );
  // Providers without capabilities.preview (e.g. cursor-ide) must not light up preview.
  assert.equal(parseLocalTerminalSessionRef("cursor-ide:sess-1", "cursor-ide"), undefined);
  assert.equal(
    resolveHerdrTerminalSessionRef({
      address: "t-cide",
      labels: { "alma.session": "cursor-ide:id:sess-1" }
    }),
    undefined
  );
  assert.equal(
    resolveHerdrTerminalSessionRef(
      { ...agyTerm, labels: { "alma.session.unlinked": "1" } },
      undefined,
      candidates
    ),
    undefined
  );
  assert.equal(
    resolveHerdrTerminalSessionRef(
      { ...agyTerm, status: { app: "antigravity", state: "working", title: "hi" } },
      undefined,
      candidates
    ),
    undefined
  );
  assert.equal(
    resolveHerdrTerminalSessionRef(
      { ...agyTerm, labels: { "arp.acp.chat_id": "chat-1" } },
      undefined,
      candidates
    ),
    undefined
  );
});

test("loadSessionPreview supports custom plugin loadTurns and catalog transcript_refs fallback", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "arp-plugin-preview-"));
  const dbPath = path.join(tmpRoot, "catalog.db");
  const messagesFile = path.join(tmpRoot, "sessions", "nested", "messages.jsonl");
  const turnsProvider = "test-plugin-turns";
  const refsProvider = "test-plugin-refs";
  try {
    await fs.mkdir(path.dirname(messagesFile), { recursive: true });
    await fs.writeFile(
      messagesFile,
      [
        JSON.stringify({ role: "user", content: "hello plugin", timestamp: "2026-01-01T00:00:00Z" }),
        JSON.stringify({ role: "assistant", content: "hi from messages.jsonl", timestamp: "2026-01-01T00:00:01Z" })
      ].join("\n"),
      "utf8"
    );
    await ensureCatalogSchema(dbPath);
    const refsJson = JSON.stringify({ kind: "jsonl", paths: [messagesFile] }).replaceAll("'", "''");
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden, transcript_kind, transcript_refs)
       VALUES ('${refsProvider}', 'sess-refs-1', 'Refs Session', '${tmpRoot.replaceAll("'", "''")}', 1000, 0, 0, 'jsonl', '${refsJson}');`
    );

    providerRegistry.register({
      manifest: {
        apiVersion: 1,
        version: "1.0.0",
        id: turnsProvider,
        label: "Turns Plugin",
        capabilities: { sync: true, resume: true, newSession: false, preview: true, rename: false, handoffCli: false, handoffAcp: false }
      },
      hooks: {
        search: {
          loadTurns: async ({ sessionId }) => [
            { index: 1, role: "user", text: `turn for ${sessionId}`, timestampMs: 1700000000000 },
            { index: 2, role: "assistant", text: "reply from loadTurns", timestampMs: 1700000001000 }
          ]
        }
      }
    });
    providerRegistry.register({
      manifest: {
        apiVersion: 1,
        version: "1.0.0",
        id: refsProvider,
        label: "Refs Plugin",
        capabilities: { sync: true, resume: true, newSession: false, preview: true, rename: false, handoffCli: false, handoffAcp: false }
      },
      hooks: {}
    });

    const fromTurns = await loadSessionPreview(
      { provider: turnsProvider, id: "mvs_abc", title: "Turns Session", projectPath: tmpRoot, updatedAt: 1000 },
      { homes: {} },
      { panelHome: tmpRoot, dbPath }
    );
    assert.equal(fromTurns.messages.length, 2);
    assert.equal(fromTurns.messages[0].text, "turn for mvs_abc");
    assert.equal(fromTurns.messages[1].text, "reply from loadTurns");

    const fromRefs = await loadSessionPreview(
      { provider: refsProvider, id: "sess-refs-1", title: "Refs Session", projectPath: tmpRoot, updatedAt: 1000 },
      { homes: { [refsProvider]: tmpRoot } },
      { panelHome: tmpRoot, dbPath }
    );
    assert.equal(fromRefs.messages.length, 2);
    assert.equal(fromRefs.messages[0].text, "hello plugin");
    assert.equal(fromRefs.messages[1].text, "hi from messages.jsonl");
  } finally {
    providerRegistry.unregister(turnsProvider);
    providerRegistry.unregister(refsProvider);
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
