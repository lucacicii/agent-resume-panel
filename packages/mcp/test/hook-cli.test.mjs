import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  ensureSearchIndexSchema,
  extractUniqueCjkBigrams,
  searchIndexDbPath
} from "@agent-resume/core";

const bundlePath = path.resolve(
  import.meta.dirname,
  "..",
  "dist",
  "agent-resume-hook.cjs"
);

function runHook(input, panelHome, timeout = 5_000, extraArgs = []) {
  const args = [bundlePath];
  if (panelHome) {
    args.push("--panel-home", panelHome);
  }
  args.push(...extraArgs);
  return spawnSync(process.execPath, args, {
    input: typeof input === "string" ? input : JSON.stringify(input),
    encoding: "utf8",
    timeout
  });
}

function insertSessionDoc(indexDbPath, {
  provider,
  sessionId,
  itemId = sessionId,
  docType = "session",
  acpProvider = "",
  body,
  title,
  updatedAtMs,
  projectPath = "/demo/project"
}) {
  const db = new DatabaseSync(indexDbPath);
  try {
    const stmt = db.prepare(
      `INSERT INTO search_docs (
        doc_type, doc_key, provider, acp_provider, item_id, title, summary, project_path,
        body, body_len, turn_count, created_at_ms, updated_at_ms, cjk_meta, cjk_body
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    stmt.run(
      docType,
      `${docType}:${provider}:${itemId}`,
      provider,
      acpProvider,
      itemId,
      title,
      title,
      projectPath,
      body,
      body.length,
      2,
      updatedAtMs,
      updatedAtMs,
      extractUniqueCjkBigrams(`${title}\n${title}`),
      extractUniqueCjkBigrams(body)
    );
  } finally {
    db.close();
  }
}

test("recall hook injects pointer card for rare past session and excludes current session", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-test-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "codex",
      sessionId: "old-session",
      title: "Flux capacitor migration",
      body: "We fixed the flux capacitor wiring bug during the warp drive migration.",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });
    insertSessionDoc(indexDbPath, {
      provider: "codex",
      sessionId: "current-session",
      title: "Current flux capacitor task",
      body: "flux capacitor bug fix notes for current session",
      updatedAtMs: Date.UTC(2026, 11, 25, 10, 0, 0)
    });

    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "current-session",
        prompt: "How did we fix the flux capacitor bug?"
      },
      panelHome
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    const context = payload.hookSpecificOutput.additionalContext;
    assert.match(context, /<agent-resume-recall>/);
    assert.match(context, /Possible earlier conversations/);
    assert.match(context, /\[codex:old-session\]/);
    assert.doesNotMatch(context, /\[codex:current-session\]/);
    assert.match(context, /title="Flux capacitor migration"/);
    assert.match(context, /project=project/);
    assert.match(context, /turns=2/);
    assert.match(context, /chars=\d+/);
    assert.match(context, /get_session/);
    assert.match(context, /search_agent_resume/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook honors plugin hook format and event flags", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-plugin-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "acme",
      sessionId: "acme-old",
      title: "Flux capacitor migration",
      body: "We fixed the flux capacitor wiring bug during the warp drive migration.",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });

    const result = runHook(
      {
        hook_event_name: "CustomPrompt",
        prompt: "How did we fix the flux capacitor bug?"
      },
      panelHome,
      5_000,
      ["--hook-format", "json-claude-settings", "--hook-event", "CustomPrompt"]
    );
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.hookSpecificOutput.hookEventName, "CustomPrompt");
    assert.match(payload.hookSpecificOutput.additionalContext, /\[acme:acme-old\]/);

    const wrongEvent = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "How did we fix the flux capacitor bug?"
      },
      panelHome,
      5_000,
      ["--hook-event", "CustomPrompt"]
    );
    assert.equal(wrongEvent.status, 0);
    assert.equal(wrongEvent.stdout, "");

    const unsupportedFormat = runHook(
      { hook_event_name: "CustomPrompt", prompt: "How did we fix the flux capacitor bug?" },
      panelHome,
      5_000,
      ["--hook-format", "unknown-format"]
    );
    assert.equal(unsupportedFormat.status, 0);
    assert.equal(unsupportedFormat.stdout, "");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook ignores the current session when counting rare terms", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-df-current-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    for (const [i, sessionId] of ["current-quorum", "past-0", "past-1"].entries()) {
      insertSessionDoc(indexDbPath, {
        provider: "claude",
        sessionId,
        title: `Quorum note ${i}`,
        body: `quorumword appears in ${sessionId}`,
        updatedAtMs: Date.UTC(2026, 11, 20 - i, 10, 0, 0)
      });
    }
    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "current-quorum",
        prompt: "remember quorumword"
      },
      panelHome
    );
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /\[claude:past-0\]/);
    assert.doesNotMatch(context, /\[claude:current-quorum\]/);

    const historyPrompt = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "current-quorum",
        prompt: "git history quorumword"
      },
      panelHome
    );
    assert.equal(historyPrompt.status, 0, historyPrompt.stderr);
    assert.equal(historyPrompt.stdout, "", "plain history wording is not a recall cue");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook keeps a very rare term candidate alongside a moderate term", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-rare-mix-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "unique-s1",
      title: "Zephyr token discussion",
      body: "zephyrtoken appears only in this session",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });
    for (let i = 0; i < 4; i++) {
      insertSessionDoc(indexDbPath, {
        provider: "claude",
        sessionId: `migration-${i}`,
        title: `Migration note ${i}`,
        body: `migration appears in session ${i}`,
        updatedAtMs: Date.UTC(2026, 11, 10 + i, 10, 0, 0)
      });
    }
    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "remember zephyrtoken migration"
      },
      panelHome
    );
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /\[claude:unique-s1\]/);
    assert.doesNotMatch(context, /\[claude:migration-/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook splits Chinese compounds into concepts and recalls matching sessions", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-zh-concept-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    for (let i = 0; i < 4; i++) {
      insertSessionDoc(indexDbPath, {
        provider: "claude",
        sessionId: `dividend-${i}`,
        title: `分红奶牛 ${i}`,
        body: `这次讨论的是分红奶牛筛选方案 ${i}`,
        updatedAtMs: Date.UTC(2026, 11, 10 + i, 10, 0, 0)
      });
    }
    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "分红奶牛"
      },
      panelHome
    );
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /\[claude:dividend-3\]/);
    assert.match(context, /\[claude:dividend-2\]/);
    assert.match(context, /\[claude:dividend-1\]/);
    assert.doesNotMatch(context, /\[claude:dividend-0\]/, "results are capped at three hits");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook excludes the current session only for the hook's provider", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-provider-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "codex",
      sessionId: "shared-session",
      title: "Flux capacitor codex work",
      body: "We fixed the flux capacitor wiring bug in the codex session.",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "shared-session",
      title: "Flux capacitor claude work",
      body: "We fixed the flux capacitor wiring bug in the claude session.",
      updatedAtMs: Date.UTC(2026, 11, 21, 10, 0, 0)
    });

    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "shared-session",
        prompt: "How did we fix the flux capacitor bug?"
      },
      panelHome,
      5_000,
      ["--hook-provider", "codex"]
    );
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /\[claude:shared-session\]/);
    assert.doesNotMatch(context, /\[codex:shared-session\]/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook exits silently on misses, invalid input, wrong events, and missing index", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-empty-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  try {
    const missingIndex = runHook(
      { hook_event_name: "UserPromptSubmit", prompt: "flux capacitor bug" },
      panelHome
    );
    assert.equal(missingIndex.status, 0);
    assert.equal(missingIndex.stdout, "");
    assert.equal(
      fs.existsSync(searchIndexDbPath(panelHome)),
      false,
      "hook must not create search index DB"
    );

    const malformed = runHook("{not json", panelHome);
    assert.equal(malformed.status, 0);
    assert.equal(malformed.stdout, "");

    const wrongEvent = runHook(
      { hook_event_name: "Stop", prompt: "flux capacitor bug" },
      panelHome
    );
    assert.equal(wrongEvent.status, 0);
    assert.equal(wrongEvent.stdout, "");

    const emptyPrompt = runHook(
      { hook_event_name: "UserPromptSubmit", prompt: "   " },
      panelHome
    );
    assert.equal(emptyPrompt.status, 0);
    assert.equal(emptyPrompt.stdout, "");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook exits silently when indexed sessions do not match", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-nomatch-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "codex",
      sessionId: "old-session",
      title: "Unrelated session",
      body: "Notes about completely unrelated work.",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });
    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "quarterly tax filings and receipts"
      },
      panelHome
    );
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook rejects generic prompts and high-frequency terms", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-gate-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "schema-session",
      title: "Schema refactor notes",
      body: "Schema refactor notes. This prose intentionally contains no technical identifiers.",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "config-session",
      title: "Config cleanup",
      body: "Config cleanup notes. This prose intentionally contains no technical identifiers.",
      updatedAtMs: Date.UTC(2026, 11, 19, 10, 0, 0)
    });
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "zh-generic",
      title: "排查记录",
      body: "看看这个文件报错了，先检查配置。",
      updatedAtMs: Date.UTC(2026, 11, 18, 10, 0, 0)
    });

    for (const prompt of [
      "how are you?",
      "deploying kubernetes on aws",
      "fix the bug in src/app.ts",
      "/compact how did we fix flux capacitor?",
      "看看 报错"
    ]) {
      const result = runHook(
        { hook_event_name: "UserPromptSubmit", prompt },
        panelHome
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "", `expected no recall for: ${prompt}`);
    }

    for (let i = 0; i < 6; i++) {
      insertSessionDoc(indexDbPath, {
        provider: "claude",
        sessionId: `common-${i}`,
        title: `Common migration note ${i}`,
        body: `commonword appears in migration note ${i}`,
        updatedAtMs: Date.UTC(2026, 11, 10 + i, 10, 0, 0)
      });
    }
    const common = runHook(
      { hook_event_name: "UserPromptSubmit", prompt: "commonword" },
      panelHome
    );
    assert.equal(common.status, 0, common.stderr);
    assert.equal(common.stdout, "", "terms present in more than 5 sessions must be ignored");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook supports a single very rare term and prefers same-cwd sessions", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-single-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "zephyr-other",
      title: "Zephyr notes",
      body: "zephyr appears in this unrelated workspace",
      projectPath: "/other/repo",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "zephyr-same",
      title: "Zephyr project notes",
      body: "zephyr appears in the current workspace",
      updatedAtMs: Date.UTC(2026, 11, 19, 10, 0, 0)
    });
    const noCue = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "zephyr",
        cwd: "/demo/project/subdir"
      },
      panelHome
    );
    assert.equal(noCue.status, 0, noCue.stderr);
    assert.equal(noCue.stdout, "", "ordinary single term without a recall cue must not pass");

    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "remember zephyr",
        cwd: "/demo/project/subdir"
      },
      panelHome
    );
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /\[claude:zephyr-same\]/);
    assert.match(context, /\[claude:zephyr-other\]/);
    assert.ok(
      context.indexOf("[claude:zephyr-same]") < context.indexOf("[claude:zephyr-other]"),
      "same-cwd session should rank first on equal term matches"
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook requires a cue for an ordinary single term but passes rare identifiers directly", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-single-rules-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "obsidian-session",
      title: "Obsidian notes",
      body: "obsidianword appears only in this session",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });

    const ordinaryNoCue = runHook(
      { hook_event_name: "UserPromptSubmit", prompt: "obsidianword" },
      panelHome
    );
    assert.equal(ordinaryNoCue.status, 0, ordinaryNoCue.stderr);
    assert.equal(ordinaryNoCue.stdout, "", "df=1 ordinary term without cue must not pass");

    const ordinaryCued = runHook(
      { hook_event_name: "UserPromptSubmit", prompt: "remember obsidianword" },
      panelHome
    );
    assert.equal(ordinaryCued.status, 0, ordinaryCued.stderr);
    const cuedContext = JSON.parse(ordinaryCued.stdout).hookSpecificOutput.additionalContext;
    assert.match(cuedContext, /\[claude:obsidian-session\]/);

    for (let i = 0; i < 5; i++) {
      insertSessionDoc(indexDbPath, {
        provider: "claude",
        sessionId: `ticket-${i}`,
        title: `票据处理 ${i}`,
        body: `关联工单 TMS-81510 处理记录 ${i}`,
        updatedAtMs: Date.UTC(2026, 11, 10 + i, 10, 0, 0)
      });
    }
    const entityResult = runHook(
      { hook_event_name: "UserPromptSubmit", prompt: "TMS-81510" },
      panelHome
    );
    assert.equal(entityResult.status, 0, entityResult.stderr);
    const entityContext = JSON.parse(entityResult.stdout).hookSpecificOutput.additionalContext;
    assert.match(entityContext, /\[claude:ticket-4\]/);
    assert.match(entityContext, /\[claude:ticket-2\]/);
    assert.doesNotMatch(entityContext, /\[claude:ticket-0\]/, "results are capped at three hits");
    assert.match(entityContext, /TMS-81510/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook recalls title-matching multi-term AND sessions and dedupes identical titles", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-and-dedupe-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    const body = "Agent Resume Panel Custom Menu discussion";
    const duplicates = [
      ["dup-old-0", "Agent Resume Panel Custom Menu", 10],
      ["dup-old-1", "Agent Resume Panel Custom Menu", 11],
      ["dup-old-2", "Agent Resume Panel Custom Menu", 12],
      ["dup-old-3", "Agent Resume Panel Custom Menu", 13],
      ["dup-newest", "Agent Resume Panel Custom Menu", 20]
    ];
    for (const [sessionId, title, day] of duplicates) {
      insertSessionDoc(indexDbPath, {
        provider: "claude",
        sessionId,
        title,
        body,
        updatedAtMs: Date.UTC(2026, 11, day, 10, 0, 0)
      });
    }
    for (let i = 0; i < 2; i++) {
      insertSessionDoc(indexDbPath, {
        provider: "claude",
        sessionId: `unrelated-${i}`,
        title: `Unrelated note ${i}`,
        body,
        updatedAtMs: Date.UTC(2026, 11, 21 + i, 10, 0, 0)
      });
    }

    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "Agent Resume Panel Custom Menu"
      },
      panelHome
    );
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    const hitLines = context.match(/^- \[claude:/gm) ?? [];
    assert.equal(hitLines.length, 1, "identical titles must collapse to the single best hit");
    assert.match(context, /\[claude:dup-newest\]/);
    assert.doesNotMatch(context, /\[claude:dup-old-/);
    assert.doesNotMatch(context, /\[claude:unrelated-/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook rejects multi-term AND noise without a title or entity signal", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-and-noise-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    for (let i = 0; i < 6; i++) {
      insertSessionDoc(indexDbPath, {
        provider: "claude",
        sessionId: `smalltalk-${i}`,
        title: `Chat ${i}`,
        body: "looks good proceed quickly",
        updatedAtMs: Date.UTC(2026, 11, 10 + i, 10, 0, 0)
      });
      insertSessionDoc(indexDbPath, {
        provider: "claude",
        sessionId: `docs-${i}`,
        title: `Docs ${i}`,
        body: "update README usage instructions",
        updatedAtMs: Date.UTC(2026, 11, 10 + i, 11, 0, 0)
      });
    }

    for (const prompt of ["looks good, proceed", "update README usage instructions"]) {
      const result = runHook(
        { hook_event_name: "UserPromptSubmit", prompt },
        panelHome
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "", `expected no recall for: ${prompt}`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook includes ACP docs and excludes the current ACP session by item id", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-acp-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "chat",
      sessionId: "acp-current",
      itemId: "acp-current",
      docType: "acp",
      acpProvider: "omp",
      title: "ACP current work",
      body: "TMS-81888 current session notes",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });
    insertSessionDoc(indexDbPath, {
      provider: "chat",
      sessionId: "acp-past",
      itemId: "acp-past",
      docType: "acp",
      acpProvider: "codex",
      title: "ACP past work",
      body: "TMS-81888 earlier session notes",
      updatedAtMs: Date.UTC(2026, 11, 19, 10, 0, 0)
    });

    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        session_id: "acp-current",
        prompt: "TMS-81888"
      },
      panelHome,
      5_000,
      ["--hook-provider", "omp"]
    );
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /\[chat:acp-past\]/);
    assert.doesNotMatch(context, /\[chat:acp-current\]/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook uses CJK bigram and trigram AND search for multi-term Chinese queries", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-zh-and-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    for (let i = 0; i < 6; i++) {
      insertSessionDoc(indexDbPath, {
        provider: "claude",
        sessionId: `workbench-${i}`,
        title: `工作台页面完善 ${i}`,
        body: "工作台页面完善 文档",
        updatedAtMs: Date.UTC(2026, 11, 10 + i, 10, 0, 0)
      });
    }

    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "工作台页面完善"
      },
      panelHome
    );
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /\[claude:workbench-5\]/);
    assert.match(context, /\[claude:workbench-4\]/);
    assert.match(context, /\[claude:workbench-3\]/);
    assert.doesNotMatch(context, /\[claude:workbench-2\]/, "results are capped at three hits");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook AND fallback drops the zero-df non-entity term instead of the shortest word", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-and-drop-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    for (let i = 0; i < 8; i++) {
      insertSessionDoc(indexDbPath, {
        provider: "claude",
        sessionId: `common-${i}`,
        title: `Common ${i}`,
        body: `alpha beta gamma delta extra${i}`,
        updatedAtMs: Date.UTC(2026, 11, 1 + i, 10, 0, 0)
      });
    }
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "target",
      title: "alpha beta omega delta menu",
      body: "unique combo of common words",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });

    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "alpha beta omega delta extranoise"
      },
      panelHome
    );
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /\[claude:target\]/);
    assert.doesNotMatch(context, /\[claude:common-/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook ranks the newer session first when equal entity matches collide", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-recency-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "decision-old",
      title: "Billing webhook v1 decision",
      body: "BILLING_MODE_SPEC decided to keep Stripe webhook v1.",
      updatedAtMs: Date.UTC(2026, 10, 1, 10, 0, 0)
    });
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "decision-new",
      title: "Billing webhook v2 migration",
      body: "BILLING_MODE_SPEC updated decision: migrated to Stripe webhook v2.",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });

    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "BILLING_MODE_SPEC"
      },
      panelHome
    );
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /\[claude:decision-new\]/);
    assert.match(context, /\[claude:decision-old\]/);
    assert.ok(
      context.indexOf("[claude:decision-new]") < context.indexOf("[claude:decision-old]"),
      "newer session should outrank shorter stale decision on equal entity matches"
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook preserves focused entity hit over marginally newer tangential session", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-focused-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "focused-old",
      title: "Configure extraPathDirs plugin option",
      body: "extraPathDirs is declared in plugin manifests for extraPathDirs lookup.",
      updatedAtMs: Date.UTC(2026, 11, 16, 10, 0, 0)
    });
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "tangential-new",
      title: "General refactoring notes",
      body: `${"unrelated refactoring note ".repeat(200)}extraPathDirs mentioned once in passing.`,
      updatedAtMs: Date.UTC(2026, 11, 17, 10, 0, 0)
    });

    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "extraPathDirs"
      },
      panelHome
    );
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.ok(
      context.indexOf("[claude:focused-old]") < context.indexOf("[claude:tangential-new]"),
      "strong focused BM25 hit must beat a 1-day-newer tangential mention"
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook keeps BM25 order for non-entity matches even when the better match is older", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-bm25-nonentity-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "focused-zh",
      title: "缓存穿透方案",
      body: "讨论缓存穿透与布隆过滤器方案。",
      updatedAtMs: Date.UTC(2026, 10, 1, 10, 0, 0)
    });
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "tangential-zh",
      title: "日常记录",
      body: `${"无关内容说明 ".repeat(200)}顺便提到缓存穿透和布隆过滤器。`,
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });

    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "缓存穿透 布隆过滤器"
      },
      panelHome
    );
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.ok(
      context.indexOf("[claude:focused-zh]") < context.indexOf("[claude:tangential-zh]"),
      "non-entity matches must keep pure BM25 relevance order"
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook prefers a session with body content over an empty-body duplicate title", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-nonempty-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "codex",
      sessionId: "shell-empty",
      title: "ACP_BODY_PREF_SPEC duplicate session",
      body: "",
      projectPath: "/demo/proj",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });
    insertSessionDoc(indexDbPath, {
      docType: "acp",
      provider: "chat",
      acpProvider: "codex",
      sessionId: "acp-with-body",
      title: "ACP_BODY_PREF_SPEC duplicate session",
      body: "Full ACP conversation transcript discussing details. ".repeat(100),
      projectPath: "/demo/proj",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 1)
    });

    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "ACP_BODY_PREF_SPEC duplicate session",
        cwd: "/demo/proj"
      },
      panelHome
    );
    assert.equal(result.status, 0, result.stderr);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /\[chat:acp-with-body\]/);
    assert.doesNotMatch(context, /\[codex:shell-empty\]/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook drops common dotted JS methods so multiple calls do not bypass gating", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-dotmethods-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    for (let i = 0; i < 6; i++) {
      insertSessionDoc(indexDbPath, {
        provider: "claude",
        sessionId: `filler-${i}`,
        title: `Filler ${i}`,
        body: `run items loop with item value ${i}`,
        updatedAtMs: Date.UTC(2026, 11, 10 + i, 10, 0, 0)
      });
    }
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "dot-1",
      title: "Review notes",
      body: "Example snippet: items.map((item) => item.trim());",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });

    const result = runHook(
      {
        hook_event_name: "UserPromptSubmit",
        prompt: "```ts\nexport async function run(items: string[]) {\n  return items.map((item) => item.trim());\n}\n```"
      },
      panelHome
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook supports json-mcode-hooks, json-agy-hooks (deduped), and json-alma-hooks", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-adapters-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "claude",
      sessionId: "adapter-target",
      title: "Adapter PROTOCOL_X_999 notes",
      body: "PROTOCOL_X_999 decided to use structured recall cards.",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });

    // json-mcode-hooks
    const mcodeRes = runHook(
      { hook_event_name: "UserPromptSubmit", prompt: "PROTOCOL_X_999", session_id: "mcode-1" },
      panelHome,
      5_000,
      ["--hook-format", "json-mcode-hooks", "--hook-event", "UserPromptSubmit", "--hook-provider", "mcode"]
    );
    assert.equal(mcodeRes.status, 0, mcodeRes.stderr);
    assert.match(
      JSON.parse(mcodeRes.stdout).hookSpecificOutput.additionalContext,
      /\[claude:adapter-target\]/
    );

    // json-agy-hooks injects once per (conversationId, lastUserInput)
    const agyConv = `agy-test-${process.pid}-${Date.now()}`;
    const agyArgs = ["--hook-format", "json-agy-hooks", "--hook-event", "PreInvocation", "--hook-provider", "agy"];
    const agyRes1 = runHook(
      { hookEventName: "PreInvocation", conversationId: agyConv, lastUserInput: "PROTOCOL_X_999" },
      panelHome,
      5_000,
      agyArgs
    );
    assert.equal(agyRes1.status, 0, agyRes1.stderr);
    const agyOut = JSON.parse(agyRes1.stdout);
    assert.match(agyOut.injectSteps[0].systemMessage.systemMessage, /\[claude:adapter-target\]/);

    const agyRes2 = runHook(
      { hookEventName: "PreInvocation", conversationId: agyConv, lastUserInput: "PROTOCOL_X_999" },
      panelHome,
      5_000,
      agyArgs
    );
    assert.equal(agyRes2.status, 0, agyRes2.stderr);
    assert.equal(agyRes2.stdout, "", "duplicate PreInvocation for same prompt must not re-inject");

    const agyRes3 = runHook(
      { hookEventName: "PreInvocation", conversationId: agyConv, lastUserInput: "Recall PROTOCOL_X_999 again" },
      panelHome,
      5_000,
      agyArgs
    );
    assert.equal(agyRes3.status, 0, agyRes3.stderr);
    assert.match(
      JSON.parse(agyRes3.stdout).injectSteps[0].systemMessage.systemMessage,
      /\[claude:adapter-target\]/
    );

    // json-alma-hooks prepends recall card before the original prompt
    const almaRes = runHook(
      {
        hook: "chat.message.willSend",
        input: { threadId: "alma-1", content: "Explain PROTOCOL_X_999" }
      },
      panelHome,
      5_000,
      ["--hook-format", "json-alma-hooks", "--hook-event", "chat.message.willSend", "--hook-provider", "alma"]
    );
    assert.equal(almaRes.status, 0, almaRes.stderr);
    const updatedContent = JSON.parse(almaRes.stdout).updatedInput.content;
    assert.match(updatedContent, /<agent-resume-recall>[\s\S]*\[claude:adapter-target\][\s\S]*<\/agent-resume-recall>\n\nExplain PROTOCOL_X_999$/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("recall hook writes opt-in JSONL log only when recallHookLog is enabled", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-log-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const indexDbPath = searchIndexDbPath(panelHome);
  try {
    await ensureSearchIndexSchema(indexDbPath);
    insertSessionDoc(indexDbPath, {
      provider: "codex",
      sessionId: "logged-session",
      title: "Quasar telemetry migration",
      body: "We fixed the quasar telemetry wiring bug during the migration.",
      updatedAtMs: Date.UTC(2026, 11, 20, 10, 0, 0)
    });
    const input = {
      hook_event_name: "UserPromptSubmit",
      session_id: "current-session",
      prompt: "How did we fix the quasar telemetry bug?"
    };
    const logPath = path.join(panelHome, "recall-hook.log");

    const disabled = runHook(input, panelHome);
    assert.equal(disabled.status, 0, disabled.stderr);
    assert.equal(fs.existsSync(logPath), false, "no log file without the flag");

    fs.writeFileSync(path.join(panelHome, "settings.json"), JSON.stringify({ recallHookLog: true }), "utf8");
    const enabled = runHook(input, panelHome);
    assert.equal(enabled.status, 0, enabled.stderr);
    assert.equal(fs.existsSync(logPath), true, "log file created when flag is on");
    const lines = fs.readFileSync(logPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.match(entry.promptHash, /^[0-9a-f]{16}$/);
    assert.equal(entry.sessionId, "current-session");
    assert.deepEqual(entry.hits, ["codex:logged-session"]);
    assert.equal(typeof entry.ts, "number");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
