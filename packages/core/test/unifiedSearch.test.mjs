import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import {
  closeSearchReadConnections,
  ensureExtensionCatalogSchema,
  fuzzySubsequenceScore,
  queryUnifiedSearch,
  readSessionTranscriptSlice,
  resetSearchIndexSchemaCache,
  runSqliteTransaction,
  searchIndexDbPath,
  syncSearchIndex
} from "../dist/index.js";

test("unified search indexes sessions, ACP, and notes incrementally and supports full-text + fuzzy search", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-unified-search-"));
  const catalogDb = path.join(panelHome, "catalog.db");
  const indexDb = searchIndexDbPath(panelHome);
  const agyHome = path.join(panelHome, "agy");

  try {
    await ensureExtensionCatalogSchema(catalogDb);

    // 1. Create sample transcripts on disk: Claude, Pi, ACP, Agy brain log, and Notes
    const projectA = "/tmp/proj-alpha";
    const projectB = "/tmp/proj-beta";

    const claudeFile = path.join(panelHome, "claude-s1.jsonl");
    await fs.writeFile(
      claudeFile,
      [
        JSON.stringify({
          type: "user",
          message: { role: "user", content: "Please optimize database query latency for search" }
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "We can add an FTS5 trigram index for 模糊匹配所有内容." },
              { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/ignored/noise" } },
              { type: "tool_result", tool_use_id: "t1", content: "TOOL_NOISE_SHOULD_NOT_INDEX" }
            ]
          }
        })
      ].join("\n"),
      "utf8"
    );

    const acpFile = path.join(panelHome, "acp", "threads", "acp-1.jsonl");
    await fs.mkdir(path.dirname(acpFile), { recursive: true });
    await fs.writeFile(
      acpFile,
      [
        JSON.stringify({ id: "m1", role: "user", text: "Discuss ACP parallel column architecture" }),
        JSON.stringify({ id: "m2", role: "assistant", text: "Three columns: Sessions, ACP, and Notes." })
      ].join("\n"),
      "utf8"
    );

    const agyLogsDir = path.join(agyHome, "brain", "agy-1", ".system_generated", "logs");
    await fs.mkdir(agyLogsDir, { recursive: true });
    await fs.writeFile(
      path.join(agyLogsDir, "transcript_full.jsonl"),
      [
        JSON.stringify({
          type: "USER_INPUT",
          step_index: 1,
          content: "<USER_REQUEST>Investigate antigravity brain logs</USER_REQUEST><ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>"
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 2,
          content: "Found full transcript inside brain logs with secret-agy-token."
        })
      ].join("\n"),
      "utf8"
    );

    const noteRelPath = "notes/projects/proj-alpha/2026-11-28-design.md";
    const noteAbsPath = path.join(panelHome, noteRelPath);
    await fs.mkdir(path.dirname(noteAbsPath), { recursive: true });
    await fs.writeFile(
      noteAbsPath,
      [
        "---",
        "id: note-1",
        "scope: project",
        `projectPath: ${projectA}`,
        "---",
        "",
        "# Search Architecture Note",
        "",
        "支持关键字下拉筛选以及 AI 搜索工作流。"
      ].join("\n"),
      "utf8"
    );

    const almaDbPath = path.join(panelHome, "alma", "chat_threads.db");
    await fs.mkdir(path.dirname(almaDbPath), { recursive: true });
    execFileSync("sqlite3", [
      almaDbPath,
      `CREATE TABLE chat_messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, message TEXT NOT NULL, timestamp TEXT NOT NULL, created_at TEXT NOT NULL);
       INSERT INTO chat_messages VALUES ('am-1', 'alma-1', '${JSON.stringify({
         role: "user",
         parts: [{ type: "text", text: "Investigate alma-fts5-marker in Alma SQLite" }]
       }).replaceAll("'", "''")}', '2026-11-28T00:00:01Z', '2026-11-28T00:00:01Z');`
    ]);

    const now = Date.now();
    await runSqliteTransaction(catalogDb, [
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, hidden, transcript_kind, transcript_refs, session_summary)
       VALUES ('claude', 's1', 'Query Tuning', '${projectA}', ${now}, 0, 'jsonl', '${JSON.stringify({ kind: "jsonl", paths: [claudeFile] })}', 'Database speed up')`,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, hidden, transcript_kind, transcript_refs)
       VALUES ('agy', 'agy-1', 'Agy Investigation', '${projectB}', ${now - 1000}, 0, 'unavailable', '{}')`,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, hidden, transcript_kind, transcript_refs)
       VALUES ('alma', 'alma-1', 'Alma SQLite Thread', '${projectB}', ${now - 1500}, 0, 'sqlite', '${JSON.stringify({ kind: "sqlite", dbPath: almaDbPath, dialect: "alma", sessionId: "alma-1" })}')`,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, hidden, acp_provider, transcript_kind, transcript_refs)
       VALUES ('chat', 'acp-1', 'ACP UI Layout', '${projectA}', ${now - 2000}, 0, 'claude', 'acp', '${JSON.stringify({ kind: "acp", threadPath: acpFile, sessionsIndexPath: path.join(panelHome, "acp", "sessions.jsonl") })}')`,
      `INSERT INTO session_gtd (provider, agent_session_id, status, updated_at_ms)
       VALUES ('claude', 's1', 'doing', ${now})`,
      `INSERT INTO notes (note_id, scope, project_path, filename, rel_dir, rel_md_path, title, content_preview, created_at_ms, updated_at_ms)
       VALUES ('note-1', 'project', '${projectA}', '2026-11-28-design.md', 'notes/projects/proj-alpha', '${noteRelPath}', 'Search Architecture Note', '支持关键字下拉筛选', ${now}, ${now})`
    ]);

    // 2. First sync
    const sync1 = await syncSearchIndex({
      catalogDbPath: catalogDb,
      indexDbPath: indexDb,
      panelHome,
      homes: { agy: agyHome }
    });
    assert.equal(sync1.indexedSessions, 3);
    assert.equal(sync1.indexedAcp, 1);
    assert.equal(sync1.indexedNotes, 1);
    assert.equal(sync1.updatedDocs, 5);

    // 3. Second sync with no changes should skip all 5 docs
    const sync2 = await syncSearchIndex({
      catalogDbPath: catalogDb,
      indexDbPath: indexDb,
      panelHome,
      homes: { agy: agyHome }
    });
    assert.equal(sync2.updatedDocs, 0);
    assert.equal(sync2.skippedDocs, 5);

    // 4. FTS5 trigram body search (Chinese >= 3 chars)
    const cnRes = await queryUnifiedSearch({
      indexDbPath: indexDb,
      query: "模糊匹配"
    });
    assert.equal(cnRes.sessions.total, 1);
    assert.equal(cnRes.sessions.items[0].id, "s1");
    assert.equal(cnRes.sessions.items[0].matchSource, "body");
    assert.ok(cnRes.sessions.items[0].snippet?.includes("模糊匹配"));

    // 5. Tool result noise must NOT be indexed
    const noiseRes = await queryUnifiedSearch({
      indexDbPath: indexDb,
      query: "TOOL_NOISE_SHOULD_NOT_INDEX"
    });
    assert.equal(noiseRes.sessions.total, 0);

    // 6. Short 2-char query fallback (< 3 chars) across sessions and notes
    const shortRes = await queryUnifiedSearch({
      indexDbPath: indexDb,
      query: "AI"
    });
    assert.equal(shortRes.notes.total, 1);
    assert.equal(shortRes.notes.items[0].id, "note-1");

    // 7. Agy brain log & Alma SQLite extraction worked
    const agyRes = await queryUnifiedSearch({
      indexDbPath: indexDb,
      query: "secret-agy-token"
    });
    assert.equal(agyRes.sessions.total, 1);
    assert.equal(agyRes.sessions.items[0].id, "agy-1");

    const almaRes = await queryUnifiedSearch({
      indexDbPath: indexDb,
      query: "alma-fts5-marker"
    });
    assert.equal(almaRes.sessions.total, 1);
    assert.equal(almaRes.sessions.items[0].id, "alma-1");

    // 8. Fuzzy subsequence match on title
    const fuzzyRes = await queryUnifiedSearch({
      indexDbPath: indexDb,
      query: "qrytng"
    });
    assert.equal(fuzzyRes.sessions.total, 1);
    assert.equal(fuzzyRes.sessions.items[0].id, "s1");
    assert.equal(fuzzyRes.sessions.items[0].matchSource, "fuzzy");

    // 9. Project filter isolates projectB vs projectA across all 3 columns
    const projARes = await queryUnifiedSearch({
      indexDbPath: indexDb,
      projectScope: { projectPath: projectA }
    });
    assert.equal(projARes.sessions.total, 1);
    assert.equal(projARes.acp.total, 1);
    assert.equal(projARes.notes.total, 1);

    // 10. GTD filter
    const gtdRes = await queryUnifiedSearch({
      indexDbPath: indexDb,
      gtdFilter: "doing"
    });
    assert.equal(gtdRes.sessions.total, 1);
    assert.equal(gtdRes.acp.total, 0);
    assert.equal(gtdRes.notes.total, 0);

    // 11. Hiding a session marks it panel-archived (hidden from default/active, searchable under archived/all)
    await runSqliteTransaction(catalogDb, [
      `UPDATE sessions SET hidden = 1 WHERE provider = 'agy' AND agent_session_id = 'agy-1'`
    ]);
    const sync3 = await syncSearchIndex({
      catalogDbPath: catalogDb,
      indexDbPath: indexDb,
      panelHome,
      homes: { agy: agyHome }
    });
    assert.equal(sync3.deletedDocs, 0);
    assert.equal(sync3.updatedDocs, 1);
    const agyAfterHide = await queryUnifiedSearch({
      indexDbPath: indexDb,
      query: "secret-agy-token"
    });
    assert.equal(agyAfterHide.sessions.total, 0);
    assert.equal(agyAfterHide.indexedCounts.sessions, 2);
    const agyInArchived = await queryUnifiedSearch({
      indexDbPath: indexDb,
      query: "secret-agy-token",
      archiveScope: "archived"
    });
    assert.equal(agyInArchived.sessions.total, 1);
    assert.equal(agyInArchived.sessions.items[0].id, "agy-1");
    assert.equal(agyInArchived.sessions.items[0].panelArchived, true);
    const agyInAll = await queryUnifiedSearch({
      indexDbPath: indexDb,
      query: "secret-agy-token",
      archiveScope: "all"
    });
    assert.equal(agyInAll.sessions.total, 1);
  } finally {
    closeSearchReadConnections(indexDb);
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});

test("unified search v2: schema upgrade, CJK 2-gram, BM25 relaxed OR, multi-query RRF, filters, and turn slicing", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-search-v2-"));
  const catalogDb = path.join(panelHome, "catalog.db");
  const indexDb = searchIndexDbPath(panelHome);
  const agyHome = path.join(panelHome, "agy");

  try {
    await ensureExtensionCatalogSchema(catalogDb);

    // Simulate a legacy schema_version='1' search_index.db missing v2 columns
    execFileSync("sqlite3", [
      indexDb,
      `CREATE TABLE search_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
       INSERT INTO search_meta(key, value) VALUES ('schema_version', '1');
       CREATE TABLE search_docs (id INTEGER PRIMARY KEY AUTOINCREMENT, doc_type TEXT NOT NULL, doc_key TEXT NOT NULL UNIQUE, title TEXT NOT NULL DEFAULT '');`
    ]);
    resetSearchIndexSchemaCache(indexDb);

    const projectA = "/tmp/proj-v2-a";
    const claudeFile = path.join(panelHome, "claude-v2.jsonl");
    const filler = "背景日志说明 ".repeat(120);
    await fs.writeFile(
      claudeFile,
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-11-28T09:00:00.000Z",
          message: { role: "user", content: "请排查表格导出超时的问题" }
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-11-28T09:05:00.000Z",
          message: { role: "assistant", content: `${filler}我们在 exportXlsx 里定位到了流式写入瓶颈。` }
        }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-11-28T09:10:00.000Z",
          message: { role: "user", content: "修完记得跑单测并提交" }
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-11-28T09:20:00.000Z",
          message: {
            role: "assistant",
            content: "已完成 Excel 导出优化，单测全部通过，并提交到 feat/export-stream 分支。"
          }
        })
      ].join("\n"),
      "utf8"
    );

    const codexFile = path.join(panelHome, "codex-v2.jsonl");
    await fs.writeFile(
      codexFile,
      [
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-11-20T08:00:00.000Z",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "修复登录鉴权 token 刷新逻辑" }]
          }
        }),
        JSON.stringify({
          type: "response_item",
          timestamp: "2026-11-20T08:15:00.000Z",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "登录鉴权修复完成，已验证通过。" }]
          }
        })
      ].join("\n"),
      "utf8"
    );

    const tRecent = Date.parse("2026-11-28T09:20:00.000Z");
    const tOlder = Date.parse("2026-11-20T08:15:00.000Z");

    await runSqliteTransaction(catalogDb, [
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, branch, hidden, transcript_kind, transcript_refs)
       VALUES ('claude', 's-export', '表格导出优化', '${projectA}', ${tRecent}, 0, 'feat/export-stream', 0, 'jsonl', '${JSON.stringify({ kind: "jsonl", paths: [claudeFile] })}')`,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, branch, hidden, transcript_kind, transcript_refs)
       VALUES ('codex', 's-auth', '登录鉴权修复', '${projectA}', ${tOlder}, 1, 'fix/auth', 0, 'jsonl', '${JSON.stringify({ kind: "jsonl", paths: [codexFile] })}')`,
      `INSERT INTO session_gtd (provider, agent_session_id, status, updated_at_ms)
       VALUES ('claude', 's-export', 'next', ${tRecent})`
    ]);

    // 1. Legacy v1 DB automatically upgrades to v2 and indexes new metadata
    const syncStats = await syncSearchIndex({
      catalogDbPath: catalogDb,
      indexDbPath: indexDb,
      panelHome,
      homes: { agy: agyHome }
    });
    assert.equal(syncStats.indexedSessions, 2);

    // 2. CJK 2-gram FTS search ("登录", "导出")
    const cjk2Res = await queryUnifiedSearch({
      indexDbPath: indexDb,
      query: "登录"
    });
    assert.equal(cjk2Res.sessions.total, 1);
    assert.equal(cjk2Res.sessions.items[0].id, "s-auth");
    assert.ok(cjk2Res.sessions.items[0].lastAssistantSnippet?.includes("登录鉴权修复完成"));
    assert.equal(cjk2Res.sessions.items[0].turnCount, 2);
    assert.equal(cjk2Res.sessions.items[0].updatedAtIso, "2026-11-20T08:15:00.000Z");

    // 3. Relaxed multi-term OR fallback when one term does not exist
    const relaxedRes = await queryUnifiedSearch({
      indexDbPath: indexDb,
      query: "exportXlsx 不存在的关键词"
    });
    assert.equal(relaxedRes.sessions.total, 1);
    assert.equal(relaxedRes.sessions.items[0].id, "s-export");
    assert.ok(relaxedRes.sessions.items[0].lastAssistantSnippet?.includes("feat/export-stream"));
    assert.ok((relaxedRes.sessions.items[0].snippets?.length ?? 0) >= 1);

    // 4. Multi-query RRF fusion
    const rrfRes = await queryUnifiedSearch({
      indexDbPath: indexDb,
      queries: ["exportXlsx", "导出", "不存在的别名"]
    });
    assert.equal(rrfRes.sessions.total, 1);
    assert.equal(rrfRes.sessions.items[0].id, "s-export");
    assert.deepEqual(rrfRes.sessions.items[0].matchedQueries, ["exportXlsx", "导出"]);

    // 5. gtdFilter="any-tagged", providers, sinceMs/untilMs, archiveScope
    const anyTagged = await queryUnifiedSearch({
      indexDbPath: indexDb,
      gtdFilter: "any-tagged"
    });
    assert.equal(anyTagged.sessions.total, 1);
    assert.equal(anyTagged.sessions.items[0].id, "s-export");

    const providerOnly = await queryUnifiedSearch({
      indexDbPath: indexDb,
      providers: ["codex"]
    });
    assert.equal(providerOnly.sessions.total, 1);
    assert.equal(providerOnly.sessions.items[0].id, "s-auth");

    const timeFiltered = await queryUnifiedSearch({
      indexDbPath: indexDb,
      sinceMs: Date.parse("2026-11-25T00:00:00.000Z")
    });
    assert.equal(timeFiltered.sessions.total, 1);
    assert.equal(timeFiltered.sessions.items[0].id, "s-export");

    const activeOnly = await queryUnifiedSearch({
      indexDbPath: indexDb,
      archiveScope: "active"
    });
    assert.equal(activeOnly.sessions.total, 1);
    assert.equal(activeOnly.sessions.items[0].id, "s-export");

    const archivedOnly = await queryUnifiedSearch({
      indexDbPath: indexDb,
      archiveScope: "archived"
    });
    assert.equal(archivedOnly.sessions.total, 1);
    assert.equal(archivedOnly.sessions.items[0].id, "s-auth");

    // 6. Structured turn slicing: head (default), tail, around, range
    const refsRaw = JSON.stringify({ kind: "jsonl", paths: [claudeFile] });

    const headSlice = await readSessionTranscriptSlice({
      panelHome,
      provider: "claude",
      sessionId: "s-export",
      transcriptRefsRaw: refsRaw,
      maxTurns: 2
    });
    assert.equal(headSlice.view, "head");
    assert.equal(headSlice.totalTurns, 4);
    assert.equal(headSlice.returnedTurns, 2);
    assert.equal(headSlice.startTurn, 1);
    assert.equal(headSlice.endTurn, 2);
    assert.equal(headSlice.truncated, true);
    assert.match(headSlice.transcript, /\[Turn #1 \| 2026-11-28T09:00:00\.000Z \| user\]/);

    const tailSlice = await readSessionTranscriptSlice({
      panelHome,
      provider: "claude",
      sessionId: "s-export",
      transcriptRefsRaw: refsRaw,
      view: "tail",
      maxTurns: 2,
      maxChars: 500
    });
    assert.equal(tailSlice.view, "tail");
    assert.equal(tailSlice.endTurn, 4);
    assert.match(tailSlice.transcript, /feat\/export-stream/);

    const aroundSlice = await readSessionTranscriptSlice({
      panelHome,
      provider: "claude",
      sessionId: "s-export",
      transcriptRefsRaw: refsRaw,
      view: "around",
      aroundQuery: "exportXlsx",
      contextTurns: 0
    });
    assert.equal(aroundSlice.view, "around");
    assert.deepEqual(aroundSlice.matchedTurnIndices, [2]);
    assert.equal(aroundSlice.returnedTurns, 1);
    assert.equal(aroundSlice.turns[0].index, 2);

    const rangeSlice = await readSessionTranscriptSlice({
      panelHome,
      provider: "claude",
      sessionId: "s-export",
      transcriptRefsRaw: refsRaw,
      view: "range",
      fromTurn: 3,
      toTurn: 4
    });
    assert.equal(rangeSlice.startTurn, 3);
    assert.equal(rangeSlice.endTurn, 4);
    assert.equal(rangeSlice.returnedTurns, 2);

    // 7. Agy brain logs must take precedence even when transcript_refs points to history.jsonl
    const agyLogsDir = path.join(agyHome, "brain", "agy-v2", ".system_generated", "logs");
    await fs.mkdir(agyLogsDir, { recursive: true });
    await fs.writeFile(
      path.join(agyLogsDir, "transcript_full.jsonl"),
      [
        JSON.stringify({
          type: "USER_INPUT",
          step_index: 1,
          timestamp: "2026-11-28T10:00:00.000Z",
          content: "<USER_REQUEST>检查 AGY 完整日志读取</USER_REQUEST>"
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          step_index: 2,
          timestamp: "2026-11-28T10:01:00.000Z",
          content: "AGY 回复正文已完整解析，包含关键词 agy-brain-marker。"
        })
      ].join("\n"),
      "utf8"
    );
    const agySlice = await readSessionTranscriptSlice({
      panelHome,
      antigravityHome: agyHome,
      provider: "agy",
      sessionId: "agy-v2",
      transcriptRefsRaw: JSON.stringify({
        kind: "jsonl",
        paths: [path.join(agyHome, "history.jsonl")]
      }),
      view: "around",
      aroundQuery: "agy-brain-marker",
      contextTurns: 0
    });
    assert.equal(agySlice.totalTurns, 2);
    assert.deepEqual(agySlice.matchedTurnIndices, [2]);
    assert.match(agySlice.transcript, /\[Turn #2 \| 2026-11-28T10:01:00\.000Z \| assistant\]/);

    // 8. Tightened fuzzy subsequence rejects scattered URL/paragraph false positives while keeping real abbreviations
    assert.ok(fuzzySubsequenceScore("qrytng", "Query Tuning") > 0);
    assert.equal(
      fuzzySubsequenceScore(
        "herdr",
        "https://www.yuque.com/g/jugelizi1/tx1iyn/onkamg172ock2f9k/collaborator/join?token=UxfCIMy52aV2a5se&source=doc_collaborator# 永锋智运-管理平台PRD文档"
      ),
      0
    );
    assert.equal(
      fuzzySubsequenceScore("trigram", "IM role delegation and smart intent routing implementation"),
      0
    );
  } finally {
    closeSearchReadConnections(indexDb);
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});

test("short-term (<3 char) search keeps body-only hits and cross meta+body multi-term hits", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-short-term-"));
  const catalogDb = path.join(panelHome, "catalog.db");
  const indexDb = searchIndexDbPath(panelHome);
  try {
    await ensureExtensionCatalogSchema(catalogDb);
    const statements = [];
    const baseMs = 1_700_000_000_000;
    // 25 sessions whose title contains "db" (exceeds the old 20-row meta cutoff).
    for (let i = 0; i < 25; i++) {
      const f = path.join(panelHome, `meta-${i}.jsonl`);
      await fs.writeFile(f, JSON.stringify({ type: "user", message: { content: "regular discussion" } }) + "\n", "utf8");
      const refs = JSON.stringify({ kind: "jsonl", paths: [f] }).replaceAll("'", "''");
      statements.push(
        `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden, transcript_kind, transcript_refs, native_project_path)
         VALUES ('claude', 'meta-${i}', 'Optimize db schema #${i}', '/tmp/proj', ${baseMs + i * 1000}, 0, 0, 'jsonl', '${refs}', '/tmp/proj');`
      );
    }
    // 1 newest session with "db" ONLY in transcript body.
    const bodyFile = path.join(panelHome, "body-only.jsonl");
    await fs.writeFile(bodyFile, JSON.stringify({ type: "user", message: { content: "Investigate slow db lock contention" } }) + "\n", "utf8");
    const bodyRefs = JSON.stringify({ kind: "jsonl", paths: [bodyFile] }).replaceAll("'", "''");
    statements.push(
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden, transcript_kind, transcript_refs, native_project_path)
       VALUES ('claude', 'body-only', 'Lock contention investigation', '/tmp/proj', ${baseMs + 99_000}, 0, 0, 'jsonl', '${bodyRefs}', '/tmp/proj');`
    );
    // 1 session matching "db" in title and "io" only in body (mixed meta+body).
    const mixedFile = path.join(panelHome, "mixed.jsonl");
    await fs.writeFile(mixedFile, JSON.stringify({ type: "user", message: { content: "High disk io latency observed" } }) + "\n", "utf8");
    const mixedRefs = JSON.stringify({ kind: "jsonl", paths: [mixedFile] }).replaceAll("'", "''");
    statements.push(
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden, transcript_kind, transcript_refs, native_project_path)
       VALUES ('claude', 'mixed-meta-body', 'Tune db pool', '/tmp/proj', ${baseMs + 50_000}, 0, 0, 'jsonl', '${mixedRefs}', '/tmp/proj');`
    );
    await runSqliteTransaction(catalogDb, statements);
    await syncSearchIndex({ catalogDbPath: catalogDb, indexDbPath: indexDb, panelHome });

    const singleShort = await queryUnifiedSearch({
      query: "db",
      indexDbPath: indexDb,
      sessionsPage: { offset: 0, limit: 5 }
    });
    assert.equal(singleShort.sessions.total, 27, "all 25 meta + 1 body-only + 1 mixed sessions must match 'db'");
    assert.equal(singleShort.sessions.items.length, 5, "sessionsPage.limit=5 must cap page size while keeping full total");
    const allDb = await queryUnifiedSearch({
      query: "db",
      indexDbPath: indexDb,
      sessionsPage: { offset: 0, limit: 50 }
    });
    assert.ok(allDb.sessions.items.some((item) => item.id === "body-only"), "body-only short-term hit must be reachable");

    const mixedShort = await queryUnifiedSearch({
      query: "db io",
      indexDbPath: indexDb,
      sessionsPage: { offset: 0, limit: 5 }
    });
    assert.ok(
      mixedShort.sessions.items.some((item) => item.id === "mixed-meta-body"),
      "multi-short-term query matching meta + body must match"
    );
  } finally {
    closeSearchReadConnections(indexDb);
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});

test("unified search matches both panel user_title and original native title while returning panel title", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-dual-title-"));
  const catalogDb = path.join(panelHome, "catalog.db");
  const indexDb = searchIndexDbPath(panelHome);
  try {
    await ensureExtensionCatalogSchema(catalogDb);
    const transcript = path.join(panelHome, "dual-title.jsonl");
    await fs.writeFile(
      transcript,
      JSON.stringify({ type: "user", message: { content: "Regular conversation body" } }) + "\n",
      "utf8"
    );
    const refs = JSON.stringify({ kind: "jsonl", paths: [transcript] }).replaceAll("'", "''");
    await runSqliteTransaction(catalogDb, [
      `INSERT INTO sessions (provider, agent_session_id, title, user_title, project_path, updated_at_ms, archived, hidden, transcript_kind, transcript_refs, native_project_path)
       VALUES ('omp', 's-dual', 'Original Billing Investigation', '插件专用支付排查', '/tmp/proj', 1700000000000, 0, 0, 'jsonl', '${refs}', '/tmp/proj');`
    ]);

    await syncSearchIndex({ catalogDbPath: catalogDb, indexDbPath: indexDb, panelHome });

    const byPanelTitle = await queryUnifiedSearch({ indexDbPath: indexDb, query: "支付排查" });
    assert.equal(byPanelTitle.sessions.total, 1);
    assert.equal(byPanelTitle.sessions.items[0].title, "插件专用支付排查");
    assert.equal(byPanelTitle.sessions.items[0].nativeTitle, "Original Billing Investigation");

    const byNativeTitle = await queryUnifiedSearch({ indexDbPath: indexDb, query: "Billing Investigation" });
    assert.equal(byNativeTitle.sessions.total, 1);
    assert.equal(byNativeTitle.sessions.items[0].id, "s-dual");
    assert.equal(byNativeTitle.sessions.items[0].title, "插件专用支付排查");
    assert.equal(byNativeTitle.sessions.items[0].nativeTitle, "Original Billing Investigation");
    assert.equal(byNativeTitle.sessions.items[0].matchSource, "title");
  } finally {
    closeSearchReadConnections(indexDb);
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});

test("unified search v4: CJK segmentation, CJK BM25 title ranking, empty-body deprioritization, global RRF, around budget, and claude fallback", async () => {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-search-v4-"));
  const catalogDb = path.join(panelHome, "catalog.db");
  const indexDb = searchIndexDbPath(panelHome);
  const claudeHome = path.join(panelHome, "claude");

  try {
    await ensureExtensionCatalogSchema(catalogDb);
    await fs.mkdir(claudeHome, { recursive: true });

    const now = Date.parse("2026-12-20T10:00:00.000Z");

    // 1. Session with separated CJK phrase "分红奶牛的榜单" + mixed "修复了 bug" + multi-turn around test
    const cjkFile = path.join(panelHome, "cjk-session.jsonl");
    const longFiller = "普通背景内容 ".repeat(200);
    await fs.writeFile(
      cjkFile,
      [
        JSON.stringify({
          type: "user",
          timestamp: "2026-12-20T09:00:00.000Z",
          message: { role: "user", content: `第一轮提到 alpha 关键词。${longFiller}` }
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-20T09:01:00.000Z",
          message: { role: "assistant", content: `第二轮普通回复。${longFiller}` }
        }),
        JSON.stringify({
          type: "user",
          timestamp: "2026-12-20T09:05:00.000Z",
          message: { role: "user", content: "请生成分红奶牛的榜单并修复了 bug，同时确认 alpha beta gamma 三个条件。" }
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-20T09:06:00.000Z",
          message: { role: "assistant", content: "已输出分红奶牛的榜单，alpha beta gamma 全部验证通过。" }
        })
      ].join("\n"),
      "utf8"
    );

    // 2. Older session with CJK 2-gram "优化" in TITLE vs newer session with "优化" only in BODY
    const titleCjkFile = path.join(panelHome, "title-cjk.jsonl");
    await fs.writeFile(
      titleCjkFile,
      JSON.stringify({ type: "user", message: { role: "user", content: "检查数据库查询计划" } }) + "\n",
      "utf8"
    );
    const bodyCjkFile = path.join(panelHome, "body-cjk.jsonl");
    await fs.writeFile(
      bodyCjkFile,
      JSON.stringify({ type: "user", message: { role: "user", content: "这里顺便提了一次优化建议，以及其他无关日志 ".repeat(30) } }) + "\n",
      "utf8"
    );

    // 3. Full-body session vs empty-body stub mentioning "react"
    const richReactFile = path.join(panelHome, "rich-react.jsonl");
    await fs.writeFile(
      richReactFile,
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "Implement react virtualized table" } }),
        JSON.stringify({ type: "assistant", message: { role: "assistant", content: "Built the react virtualized table with memoized rows." } })
      ].join("\n"),
      "utf8"
    );

    // 4. Note with weak body match for global RRF test
    const noteRel = "notes/library/weak-note.md";
    const noteAbs = path.join(panelHome, noteRel);
    await fs.mkdir(path.dirname(noteAbs), { recursive: true });
    await fs.writeFile(noteAbs, "---\nid: weak-note\nscope: library\n---\n\nMentions react once in passing.\n", "utf8");

    // 5. Claude history.jsonl fallback (no .jsonl transcript on disk)
    await fs.writeFile(
      path.join(claudeHome, "history.jsonl"),
      JSON.stringify({ sessionId: "claude-hist-only", display: "Investigate claude-history-only-token", project: "/tmp/proj", timestamp: now }) + "\n",
      "utf8"
    );

    await runSqliteTransaction(catalogDb, [
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, hidden, transcript_kind, transcript_refs)
       VALUES ('claude', 's-cjk', '红利分析任务', '/tmp/proj', ${now}, 0, 'jsonl', '${JSON.stringify({ kind: "jsonl", paths: [cjkFile] })}')`,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, hidden, transcript_kind, transcript_refs)
       VALUES ('claude', 's-title-cjk', '搜索性能优化方案', '/tmp/proj', ${now - 86_400_000 * 5}, 0, 'jsonl', '${JSON.stringify({ kind: "jsonl", paths: [titleCjkFile] })}')`,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, hidden, transcript_kind, transcript_refs)
       VALUES ('claude', 's-body-cjk', '日常杂项记录', '/tmp/proj', ${now + 1000}, 0, 'jsonl', '${JSON.stringify({ kind: "jsonl", paths: [bodyCjkFile] })}')`,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, hidden, transcript_kind, transcript_refs, session_summary)
       VALUES ('claude', 's-rich-react', 'React table performance', '/tmp/proj', ${now - 2000}, 0, 'jsonl', '${JSON.stringify({ kind: "jsonl", paths: [richReactFile] })}', 'React virtualized table')`,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, hidden, transcript_kind, transcript_refs, session_summary)
       VALUES ('codex', 's-empty-react', 'Frontend task', '/tmp/proj', ${now + 2000}, 0, 'unavailable', '{}', 'Discussed react component')`,
      `INSERT INTO sessions (provider, agent_session_id, title, project_path, updated_at_ms, hidden, source)
       VALUES ('claude', 'claude-hist-only', 'Claude History Only', '/tmp/proj', ${now - 3000}, 0, 'history')`,
      `INSERT INTO notes (note_id, scope, filename, rel_dir, rel_md_path, title, content_preview, created_at_ms, updated_at_ms)
       VALUES ('weak-note', 'library', 'weak-note.md', 'notes/library', '${noteRel}', 'Misc Notes', 'General scratchpad', ${now + 3000}, ${now + 3000})`
    ]);

    await syncSearchIndex({
      catalogDbPath: catalogDb,
      indexDbPath: indexDb,
      panelHome,
      homes: { claude: claudeHome }
    });

    // A. Unspaced long CJK phrase ("分红奶牛榜单") finds "分红奶牛的榜单"
    const cjkPhraseRes = await queryUnifiedSearch({ indexDbPath: indexDb, query: "分红奶牛榜单" });
    assert.equal(cjkPhraseRes.sessions.total, 1);
    assert.equal(cjkPhraseRes.sessions.items[0].id, "s-cjk");

    // B. Mixed unspaced CJK+ASCII ("修复bug") and punctuation-heavy queries split cleanly
    const mixedRes = await queryUnifiedSearch({ indexDbPath: indexDb, query: "修复bug" });
    assert.ok(mixedRes.sessions.items.some((item) => item.id === "s-cjk"));
    const punctRes = await queryUnifiedSearch({ indexDbPath: indexDb, query: "修复 bug，然后：分红奶牛！" });
    assert.ok(punctRes.sessions.items.some((item) => item.id === "s-cjk"));
    const colonRes = await queryUnifiedSearch({ indexDbPath: indexDb, query: "任务：react" });
    assert.ok(colonRes.sessions.items.some((item) => item.id === "s-rich-react"));

    // C. CJK 2-gram "优化" ranks older TITLE hit above newer BODY-only hit via 2-col BM25
    const cjkRankRes = await queryUnifiedSearch({ indexDbPath: indexDb, query: "优化" });
    assert.equal(cjkRankRes.sessions.items[0].id, "s-title-cjk");

    // D. Rich full-body session outranks empty-body summary-only stub, and stub carries hasTranscript=false
    const reactRes = await queryUnifiedSearch({ indexDbPath: indexDb, query: "react" });
    assert.equal(reactRes.sessions.items[0].id, "s-rich-react");
    assert.equal(reactRes.sessions.items[0].hasTranscript, undefined);
    const stubHit = reactRes.sessions.items.find((item) => item.id === "s-empty-react");
    assert.equal(stubHit?.hasTranscript, false);

    // E. Global merged multi-query RRF keeps stronger session above weak rank-#0 note
    const mergedRrf = await queryUnifiedSearch({
      indexDbPath: indexDb,
      queries: ["react", "virtualized"],
      mergeColumns: true,
      mergedPage: { offset: 0, limit: 5 }
    });
    assert.equal(mergedRrf.merged?.items[0].id, "s-rich-react");

    // F. Claude history.jsonl fallbackBody indexed without .jsonl transcript file
    const claudeHistRes = await queryUnifiedSearch({
      indexDbPath: indexDb,
      query: "claude-history-only-token"
    });
    assert.equal(claudeHistRes.sessions.total, 1);
    assert.equal(claudeHistRes.sessions.items[0].id, "claude-hist-only");

    // G. Metadata-only update (GTD change) updates search_docs without touching body_sig
    await runSqliteTransaction(catalogDb, [
      `INSERT INTO session_gtd (provider, agent_session_id, status, updated_at_ms) VALUES ('claude', 's-cjk', 'next', ${now + 5000})`
    ]);
    const metaSync = await syncSearchIndex({
      catalogDbPath: catalogDb,
      indexDbPath: indexDb,
      panelHome,
      homes: { claude: claudeHome }
    });
    assert.equal(metaSync.updatedDocs, 1);
    const gtdAfterMeta = await queryUnifiedSearch({ indexDbPath: indexDb, gtdFilter: "next" });
    assert.equal(gtdAfterMeta.sessions.items[0].id, "s-cjk");

    // H. get_session(view='around') shares CJK tokenizer AND prioritizes highest-scoring later cluster under tight maxChars
    const cjkRefs = JSON.stringify({ kind: "jsonl", paths: [cjkFile] });
    const aroundCjk = await readSessionTranscriptSlice({
      panelHome,
      indexDbPath: indexDb,
      provider: "claude",
      sessionId: "s-cjk",
      transcriptRefsRaw: cjkRefs,
      view: "around",
      aroundQuery: "分红奶牛榜单",
      contextTurns: 0
    });
    assert.deepEqual(aroundCjk.matchedTurnIndices, [3, 4]);

    const aroundBudget = await readSessionTranscriptSlice({
      panelHome,
      indexDbPath: indexDb,
      provider: "claude",
      sessionId: "s-cjk",
      transcriptRefsRaw: cjkRefs,
      view: "around",
      aroundQuery: "alpha beta gamma",
      contextTurns: 0,
      maxChars: 550
    });
    // Turn #3 and #4 match all 3 terms (alpha, beta, gamma) while Turn #1 only matches alpha with huge filler.
    // Cluster-priority budget MUST preserve Turn #3 & #4 instead of letting Turn #1 consume maxChars!
    assert.ok(aroundBudget.turns.some((t) => t.index === 3), "best match turn #3 must survive tight maxChars");
    assert.ok(aroundBudget.turns.some((t) => t.index === 4), "best match turn #4 must survive tight maxChars");
  } finally {
    closeSearchReadConnections(indexDb);
    await fs.rm(panelHome, { recursive: true, force: true });
  }
});
