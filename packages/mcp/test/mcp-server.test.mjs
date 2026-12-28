import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  catalogDbPath,
  ensureExtensionCatalogSchema,
  newNoteId,
  noteRelMdPath,
  reconcileProjectsFromSessions,
  runSqlite,
  searchIndexDbPath,
  setNoteGtdStatus,
  setSessionGtdStatus,
  upsertNoteRecord,
  writeNewNoteFile
} from "@agent-resume/core";
import { createAgentResumeMcpServer } from "../dist/index.js";

function parseToolJson(result) {
  assert.equal(result.isError, undefined, result.content?.[0]?.text);
  assert.ok(Array.isArray(result.content) && result.content.length > 0);
  return JSON.parse(result.content[0].text);
}

test("MCP server queries notes, sessions, projects, and unified search", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-mcp-test-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const dbPath = catalogDbPath(panelHome);
  const idxPath = searchIndexDbPath(panelHome);

  try {
    await ensureExtensionCatalogSchema(dbPath);

    const projectDir = path.join(tmpRoot, "demo-project");
    const transcriptFile = path.join(tmpRoot, "codex-session.jsonl");
    await fs.writeFile(
      transcriptFile,
      [
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "How do we expose notes via MCP?" }]
          }
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Build a standalone stdio CLI package in packages/mcp." }]
          }
        })
      ].join("\n"),
      "utf8"
    );

    const refsJson = JSON.stringify({ kind: "jsonl", paths: [transcriptFile] }).replaceAll("'", "''");
    const transcriptFile2 = path.join(tmpRoot, "codex-session-2.jsonl");
    await fs.writeFile(
      transcriptFile2,
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Discuss follow-up archive cleanup workflow." }]
        }
      }),
      "utf8"
    );
    const refsJson2 = JSON.stringify({ kind: "jsonl", paths: [transcriptFile2] }).replaceAll("'", "''");
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (
         provider, agent_session_id, title, project_path, updated_at_ms,
         archived, message_count, model, branch, source, hidden,
         transcript_kind, transcript_refs, session_summary, native_project_path
       ) VALUES (
         'codex', 'sess-123', 'MCP Architecture Discussion', '${projectDir.replaceAll("'", "''")}', 1700000000000,
         0, 2, 'gpt-5', 'main', 'cli', 0,
         'jsonl', '${refsJson}', 'Discussed standalone MCP CLI package.', '${projectDir.replaceAll("'", "''")}'
       ), (
         'codex', 'sess-456', 'Follow-up MCP Archive Discussion', '${projectDir.replaceAll("'", "''")}', 1700000001000,
         0, 1, 'gpt-5', 'main', 'cli', 0,
         'jsonl', '${refsJson2}', 'Discussed non-destructive session archiving.', '${projectDir.replaceAll("'", "''")}'
       );`
    );
    await reconcileProjectsFromSessions(dbPath);
    await setSessionGtdStatus(dbPath, "codex", "sess-123", "next");

    const noteId = newNoteId();
    const owner = { scope: "session", provider: "codex", sessionId: "sess-123", projectPath: projectDir };
    const filename = "2026-11-28-mcp-plan.md";
    const created = await writeNewNoteFile({
      panelHome,
      owner,
      filename,
      noteId,
      body: "# MCP Implementation Notes\n\nExpose list_notes and list_sessions tools."
    });
    await upsertNoteRecord(dbPath, {
      noteId,
      scope: "session",
      provider: "codex",
      agentSessionId: "sess-123",
      projectPath: projectDir,
      filename,
      relDir: path.dirname(noteRelMdPath(owner, filename)),
      relMdPath: noteRelMdPath(owner, filename),
      title: "MCP Implementation Notes",
      contentPreview: "Expose list_notes and list_sessions tools.",
      createdAtMs: 1700000001000,
      updatedAtMs: 1700000002000
    });
    await setNoteGtdStatus(dbPath, noteId, "inbox");

    const server = createAgentResumeMcpServer({
      panelHome,
      catalogDbPath: dbPath,
      searchIndexDbPath: idxPath,
      pluginSettings: {
        homes: { agy: path.join(tmpRoot, "agy"), opencode: path.join(tmpRoot, "opencode") },
        configuredHomes: {},
        options: {}
      }
    });
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listedTools = await client.listTools();
      const toolNames = listedTools.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        "archive_note",
        "archive_note_directory",
        "archive_project",
        "archive_session",
        "clear_note_gtd_status",
        "clear_session_gtd_status",
        "create_agent_plugin",
        "create_note",
        "create_note_directory",
        "create_task",
        "generate_report",
        "get_report",
        "get_session",
        "import_notes",
        "list_note_directories",
        "list_notes",
        "list_projects",
        "list_reports",
        "list_sessions",
        "move_note",
        "read_note",
        "rename_note_directory",
        "search_agent_resume",
        "set_note_gtd_status",
        "set_note_parent",
        "set_session_gtd_status",
        "unarchive_note",
        "unarchive_note_directory",
        "unarchive_project",
        "unarchive_session",
        "update_note",
        "update_project",
        "update_session_metadata"
      ]);

      const notesRes = parseToolJson(
        await client.callTool({ name: "list_notes", arguments: { scope: "all", gtdStatus: "inbox" } })
      );
      assert.equal(notesRes.total, 1);
      assert.equal(notesRes.notes[0].noteId, noteId);
      assert.equal(notesRes.notes[0].absPath, created.absPath);

      const noteReadRes = parseToolJson(
        await client.callTool({ name: "read_note", arguments: { noteId } })
      );
      assert.match(noteReadRes.body, /Expose list_notes and list_sessions tools/);

      const sessionsRes = parseToolJson(
        await client.callTool({
          name: "list_sessions",
          arguments: { provider: "codex", gtdStatus: "next", search: "Architecture" }
        })
      );
      assert.equal(sessionsRes.total, 1);
      assert.equal(sessionsRes.sessions[0].id, "sess-123");
      assert.equal(sessionsRes.sessions[0].gtdStatus, "next");

      const sessionDetailRes = parseToolJson(
        await client.callTool({
          name: "get_session",
          arguments: { provider: "codex", sessionId: "sess-123" }
        })
      );
      assert.equal(sessionDetailRes.linkedNotes.length, 1);
      assert.match(sessionDetailRes.transcript, /standalone stdio CLI package/);

      const searchRes = parseToolJson(
        await client.callTool({
          name: "search_agent_resume",
          arguments: { query: "standalone stdio" }
        })
      );
      assert.equal(searchRes.mode, "merged");
      assert.equal(searchRes.total, 1);
      assert.equal(searchRes.items[0].id, "sess-123");

      // Explicit mode="columns" still supported when needed
      const columnsSearchRes = parseToolJson(
        await client.callTool({
          name: "search_agent_resume",
          arguments: { query: "standalone stdio", mode: "columns" }
        })
      );
      assert.equal(columnsSearchRes.sessions.total, 1);
      assert.equal(columnsSearchRes.sessions.items[0].id, "sess-123");

      // Archive single session + verify active/archived scopes and search index sync
      const archiveSessionRes = parseToolJson(
        await client.callTool({
          name: "archive_session",
          arguments: { provider: "codex", sessionId: "sess-123" }
        })
      );
      assert.equal(archiveSessionRes.archivedCount, 1);
      assert.equal(archiveSessionRes.matchedCount, 1);
      assert.equal(archiveSessionRes.nativeHistoryDeleted, false);

      const activeAfterArchive = parseToolJson(
        await client.callTool({ name: "list_sessions", arguments: { provider: "codex" } })
      );
      assert.equal(activeAfterArchive.total, 1);
      assert.equal(activeAfterArchive.sessions[0].id, "sess-456");

      const archivedList = parseToolJson(
        await client.callTool({
          name: "list_sessions",
          arguments: { provider: "codex", archiveScope: "archived" }
        })
      );
      assert.equal(archivedList.total, 1);
      assert.equal(archivedList.sessions[0].id, "sess-123");
      assert.equal(archivedList.sessions[0].panelArchived, true);

      const searchAfterArchive = parseToolJson(
        await client.callTool({
          name: "search_agent_resume",
          arguments: { query: "standalone stdio" }
        })
      );
      assert.equal(searchAfterArchive.total, 0);

      // archiveScope="archived" can now search panel-archived sessions directly
      const searchInArchived = parseToolJson(
        await client.callTool({
          name: "search_agent_resume",
          arguments: { query: "standalone stdio", archiveScope: "archived" }
        })
      );
      assert.equal(searchInArchived.total, 1);
      assert.equal(searchInArchived.items[0].id, "sess-123");
      assert.equal(searchInArchived.items[0].panelArchived, true);

      // Transcript file must remain intact on disk
      const transcriptText = await fs.readFile(transcriptFile, "utf8");
      assert.match(transcriptText, /standalone stdio CLI package/);

      // Unarchive single session
      const unarchiveSessionRes = parseToolJson(
        await client.callTool({
          name: "unarchive_session",
          arguments: { provider: "codex", sessionId: "sess-123" }
        })
      );
      assert.equal(unarchiveSessionRes.unarchivedCount, 1);

      const searchAfterUnarchive = parseToolJson(
        await client.callTool({
          name: "search_agent_resume",
          arguments: { query: "standalone stdio" }
        })
      );
      assert.equal(searchAfterUnarchive.total, 1);

      // Archive project & validate restoreSessions: false vs true + unknown project error
      const unknownProjRes = await client.callTool({
        name: "archive_project",
        arguments: { projectId: "proj_does_not_exist" }
      });
      assert.equal(unknownProjRes.isError, true);

      const archiveProjRes = parseToolJson(
        await client.callTool({
          name: "archive_project",
          arguments: { projectPath: projectDir }
        })
      );
      assert.ok(typeof archiveProjRes.projectId === "string" && archiveProjRes.projectId.length > 0);
      assert.equal(archiveProjRes.archivedSessions, 2);
      assert.equal(archiveProjRes.nativeHistoryDeleted, false);

      const activeProjects = parseToolJson(
        await client.callTool({ name: "list_projects", arguments: { archiveScope: "active" } })
      );
      assert.equal(activeProjects.total, 0);

      const archivedProjects = parseToolJson(
        await client.callTool({ name: "list_projects", arguments: { archiveScope: "archived" } })
      );
      assert.equal(archivedProjects.total, 1);
      assert.equal(archivedProjects.projects[0].sessionCount, 2);

      const restoreProjectOnly = parseToolJson(
        await client.callTool({
          name: "unarchive_project",
          arguments: { projectId: archiveProjRes.projectId, restoreSessions: false }
        })
      );
      assert.equal(restoreProjectOnly.unarchivedSessions, 0);
      const stillArchivedSessions = parseToolJson(
        await client.callTool({
          name: "list_sessions",
          arguments: { archiveScope: "archived" }
        })
      );
      assert.equal(stillArchivedSessions.total, 2);

      // Re-archive project then unarchive with default restoreSessions=true
      await client.callTool({
        name: "archive_project",
        arguments: { projectId: archiveProjRes.projectId }
      });
      const restoreAll = parseToolJson(
        await client.callTool({
          name: "unarchive_project",
          arguments: { projectId: archiveProjRes.projectId }
        })
      );
      assert.equal(restoreAll.unarchivedSessions, 2);
      assert.equal(restoreAll.restoreSessions, true);
      const restoredActive = parseToolJson(
        await client.callTool({ name: "list_sessions", arguments: { archiveScope: "active" } })
      );
      assert.equal(restoredActive.total, 2);

      // Note directories & note/directory archiving via MCP
      const createdDirRes = parseToolJson(
        await client.callTool({
          name: "create_note_directory",
          arguments: { scope: "library", name: "Specs" }
        })
      );
      assert.equal(createdDirRes.directory.relDir, "library/Specs");

      const listDirsRes = parseToolJson(
        await client.callTool({
          name: "list_note_directories",
          arguments: { scope: "library" }
        })
      );
      assert.ok(listDirsRes.directories.some((d) => d.relDir === "library/Specs"));

      const archNoteRes = parseToolJson(
        await client.callTool({
          name: "archive_note",
          arguments: { noteId }
        })
      );
      assert.equal(archNoteRes.archivedCount, 1);

      const activeNotesAfterArch = parseToolJson(
        await client.callTool({ name: "list_notes", arguments: { scope: "all" } })
      );
      assert.equal(activeNotesAfterArch.total, 0);

      const archivedNotesAfterArch = parseToolJson(
        await client.callTool({
          name: "list_notes",
          arguments: { scope: "all", archiveScope: "archived" }
        })
      );
      assert.equal(archivedNotesAfterArch.total, 1);

      const searchAfterNoteArch = parseToolJson(
        await client.callTool({
          name: "search_agent_resume",
          arguments: { query: "Implementation Notes", types: ["note"] }
        })
      );
      assert.equal(searchAfterNoteArch.total, 0);

      const unarchNoteRes = parseToolJson(
        await client.callTool({
          name: "unarchive_note",
          arguments: { noteId }
        })
      );
      assert.equal(unarchNoteRes.unarchivedCount, 1);

      const archDirRes = parseToolJson(
        await client.callTool({
          name: "archive_note_directory",
          arguments: { relDir: "library/Specs" }
        })
      );
      assert.deepEqual(archDirRes.archivedDirectories, ["library/Specs"]);

      const archivedDirs = parseToolJson(
        await client.callTool({
          name: "list_note_directories",
          arguments: { archiveScope: "archived" }
        })
      );
      assert.ok(archivedDirs.directories.some((d) => d.relDir === "library/Specs"));

      const unarchDirRes = parseToolJson(
        await client.callTool({
          name: "unarchive_note_directory",
          arguments: { relDir: "library/Specs" }
        })
      );
      assert.deepEqual(unarchDirRes.unarchivedDirectories, ["library/Specs"]);

      // GTD write tools for sessions & notes (set, clear targets, clear by status, ACP rejection)
      const acpGtdErr = await client.callTool({
        name: "set_session_gtd_status",
        arguments: { provider: "chat", sessionId: "acp-1", status: "next" }
      });
      assert.equal(acpGtdErr.isError, true);

      const setSessDoneRes = parseToolJson(
        await client.callTool({
          name: "set_session_gtd_status",
          arguments: {
            status: "done",
            sessions: [
              { provider: "codex", sessionId: "sess-456" },
              { provider: "codex", sessionId: "missing-sess" }
            ]
          }
        })
      );
      assert.equal(setSessDoneRes.status, "done");
      assert.equal(setSessDoneRes.updatedCount, 1);
      assert.equal(setSessDoneRes.matchedCount, 1);
      assert.deepEqual(setSessDoneRes.notFound, [{ provider: "codex", sessionId: "missing-sess" }]);

      const searchDoneSessions = parseToolJson(
        await client.callTool({
          name: "search_agent_resume",
          arguments: { query: "", types: ["session"], gtdStatus: "done" }
        })
      );
      assert.equal(searchDoneSessions.total, 1);
      assert.equal(searchDoneSessions.items[0].id, "sess-456");

      const clearDoneByStatusRes = parseToolJson(
        await client.callTool({
          name: "clear_session_gtd_status",
          arguments: { status: "done", projectPath: projectDir }
        })
      );
      assert.equal(clearDoneByStatusRes.mode, "byStatus");
      assert.equal(clearDoneByStatusRes.clearedCount, 1);

      const searchDoneAfterClear = parseToolJson(
        await client.callTool({
          name: "search_agent_resume",
          arguments: { query: "", types: ["session"], gtdStatus: "done" }
        })
      );
      assert.equal(searchDoneAfterClear.total, 0);

      const setNoteDoneRes = parseToolJson(
        await client.callTool({
          name: "set_note_gtd_status",
          arguments: { noteId, status: "done" }
        })
      );
      assert.equal(setNoteDoneRes.updatedCount, 1);

      const listedDoneNotes = parseToolJson(
        await client.callTool({ name: "list_notes", arguments: { scope: "all", gtdStatus: "done" } })
      );
      assert.equal(listedDoneNotes.total, 1);

      const clearNoteDoneRes = parseToolJson(
        await client.callTool({
          name: "clear_note_gtd_status",
          arguments: { status: "done" }
        })
      );
      assert.equal(clearNoteDoneRes.mode, "byStatus");
      assert.equal(clearNoteDoneRes.clearedCount, 1);

      const resetNoteInboxRes = parseToolJson(
        await client.callTool({
          name: "set_note_gtd_status",
          arguments: { noteId, status: "inbox" }
        })
      );
      assert.equal(resetNoteInboxRes.updatedCount, 1);

      // Also verify target-based clear for session & note
      await client.callTool({
        name: "set_session_gtd_status",
        arguments: { provider: "codex", sessionId: "sess-456", status: "waiting" }
      });
      const clearTargetSessRes = parseToolJson(
        await client.callTool({
          name: "clear_session_gtd_status",
          arguments: { provider: "codex", sessionId: "sess-456" }
        })
      );
      assert.equal(clearTargetSessRes.mode, "targets");
      assert.equal(clearTargetSessRes.clearedCount, 1);

      const clearTargetNoteRes = parseToolJson(
        await client.callTool({
          name: "clear_note_gtd_status",
          arguments: { noteId }
        })
      );
      assert.equal(clearTargetNoteRes.mode, "targets");
      assert.equal(clearTargetNoteRes.clearedCount, 1);

      await client.callTool({
        name: "set_note_gtd_status",
        arguments: { noteId, status: "inbox" }
      });

      // Upgraded search_agent_resume: multi-query RRF, merged mode, filters, any-tagged, and compact JSON
      const rawSearchToolRes = await client.callTool({
        name: "search_agent_resume",
        arguments: {
          queries: ["standalone stdio", "nonexistent-alias"],
          mode: "merged",
          providers: ["codex"],
          gtdStatus: "any-tagged",
          since: "2023-01-01",
          refresh: true
        }
      });
      assert.ok(!rawSearchToolRes.content[0].text.includes("\n  "), "MCP JSON response should be compact");
      const mergedRes = parseToolJson(rawSearchToolRes);
      assert.equal(mergedRes.mode, "merged");
      assert.equal(mergedRes.total, 1);
      assert.equal(mergedRes.items[0].id, "sess-123");
      assert.equal(mergedRes.items[0].docKey, undefined, "compact MCP hit omits redundant docKey");
      assert.equal(mergedRes.items[0].updatedAt, undefined, "compact MCP hit omits numeric updatedAt");
      assert.ok(typeof mergedRes.items[0].projectPath === "string" && mergedRes.items[0].projectPath.length > 0);
      assert.ok(mergedRes.items[0].lastAssistantSnippet?.includes("standalone stdio CLI package"));
      assert.ok(typeof mergedRes.lastSyncedAt === "string");

      // Pagination nextOffset in both merged and columns modes
      const mergedPaged = parseToolJson(
        await client.callTool({
          name: "search_agent_resume",
          arguments: { query: "", types: ["session"], limit: 1, offset: 0 }
        })
      );
      assert.equal(mergedPaged.hasMore, true);
      assert.equal(mergedPaged.nextOffset, 1);

      const colsPaged = parseToolJson(
        await client.callTool({
          name: "search_agent_resume",
          arguments: { query: "", mode: "columns", types: ["session"], limit: 1, offset: 0 }
        })
      );
      assert.equal(colsPaged.sessions.hasMore, true);
      assert.equal(colsPaged.sessions.nextOffset, 1);

      // list_sessions supports since/until time filters
      const listRecent = parseToolJson(
        await client.callTool({
          name: "list_sessions",
          arguments: { since: "2020-01-01", until: "2030-01-01" }
        })
      );
      assert.equal(listRecent.total, 2);
      const listFuture = parseToolJson(
        await client.callTool({
          name: "list_sessions",
          arguments: { since: "2099-01-01" }
        })
      );
      assert.equal(listFuture.total, 0);

      // Upgraded get_session: default head view omits duplicate turns; includeTurns=true returns turns
      const headDetail = parseToolJson(
        await client.callTool({
          name: "get_session",
          arguments: { provider: "codex", sessionId: "sess-123", maxTurns: 1 }
        })
      );
      assert.equal(headDetail.transcriptMeta.view, "head");
      assert.equal(headDetail.transcriptMeta.totalTurns, 2);
      assert.equal(headDetail.transcriptMeta.returnedTurns, 1);
      assert.equal(headDetail.turns, undefined);
      assert.match(headDetail.transcript, /\[Turn #1 \| user\]/);

      const tailDetail = parseToolJson(
        await client.callTool({
          name: "get_session",
          arguments: { provider: "codex", sessionId: "sess-123", view: "tail", maxTurns: 1, includeTurns: true }
        })
      );
      assert.equal(tailDetail.transcriptMeta.view, "tail");
      assert.equal(tailDetail.transcriptMeta.startTurn, 2);
      assert.equal(tailDetail.turns[0].role, "assistant");
      assert.match(tailDetail.transcript, /\[Turn #2 \| assistant\]/);

      const aroundDetail = parseToolJson(
        await client.callTool({
          name: "get_session",
          arguments: {
            provider: "codex",
            sessionId: "sess-123",
            view: "around",
            aroundQuery: "standalone",
            contextTurns: 0,
            includeTurns: true
          }
        })
      );
      assert.equal(aroundDetail.transcriptMeta.view, "around");
      assert.deepEqual(aroundDetail.transcriptMeta.matchedTurnIndices, [2]);
      assert.equal(aroundDetail.turns[0].index, 2);

      // list_projects supports search and limit
      const projSearch = parseToolJson(
        await client.callTool({
          name: "list_projects",
          arguments: { search: "demo-project", limit: 5 }
        })
      );
      assert.equal(projSearch.total, 1);
      assert.equal(projSearch.returned, 1);
      assert.equal(projSearch.hasMore, false);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }

    // Verify standalone single-file CJS bundle works outside workspace node_modules over stdio
    const standalonePath = path.join(tmpRoot, "standalone-mcp.cjs");
    await fs.copyFile(path.join(import.meta.dirname, "..", "dist", "agent-resume-mcp.cjs"), standalonePath);
    const stdioClient = new Client({ name: "stdio-test-client", version: "1.0.0" });
    const stdioTransport = new StdioClientTransport({
      command: process.execPath,
      args: [standalonePath, "--panel-home", panelHome],
      stderr: "pipe"
    });
    await stdioClient.connect(stdioTransport);
    try {
      const stdioTools = await stdioClient.listTools();
      assert.equal(stdioTools.tools.length, 33);
      const stdioNotes = parseToolJson(
        await stdioClient.callTool({ name: "list_notes", arguments: { scope: "all" } })
      );
      assert.equal(stdioNotes.total, 1);
      assert.equal(stdioNotes.notes[0].noteId, noteId);
      const stdioArchiveRes = parseToolJson(
        await stdioClient.callTool({
          name: "archive_session",
          arguments: { sessions: [{ provider: "codex", sessionId: "sess-456" }] }
        })
      );
      assert.equal(stdioArchiveRes.archivedCount, 1);
      await stdioClient.callTool({
        name: "unarchive_session",
        arguments: { sessions: [{ provider: "codex", sessionId: "sess-456" }] }
      });
    } finally {
      await stdioClient.close();
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("MCP server write and update tools (notes, tasks, directories, imports, sessions, projects)", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-mcp-write-test-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const dbPath = catalogDbPath(panelHome);
  const idxPath = searchIndexDbPath(panelHome);
  const projectDir = path.join(tmpRoot, "repo-alpha");

  try {
    await ensureExtensionCatalogSchema(dbPath);
    const transcriptFile = path.join(tmpRoot, "codex-write-test.jsonl");
    const transcriptOriginal = JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Original transcript line." }]
      }
    });
    await fs.writeFile(transcriptFile, transcriptOriginal, "utf8");
    const refsJson = JSON.stringify({ kind: "jsonl", paths: [transcriptFile] }).replaceAll("'", "''");
    await runSqlite(
      dbPath,
      `INSERT INTO sessions (
         provider, agent_session_id, title, project_path, updated_at_ms,
         archived, message_count, model, branch, source, hidden,
         transcript_kind, transcript_refs, session_summary, native_project_path
       ) VALUES (
         'codex', 'sess-w1', 'Initial Session Title', '${projectDir.replaceAll("'", "''")}', 1700000000000,
         0, 1, 'gpt-5', 'main', 'cli', 0,
         'jsonl', '${refsJson}', '', '${projectDir.replaceAll("'", "''")}'
       );`
    );
    await reconcileProjectsFromSessions(dbPath);

    const server = createAgentResumeMcpServer({
      panelHome,
      catalogDbPath: dbPath,
      searchIndexDbPath: idxPath,
      pluginSettings: {
        homes: { agy: path.join(tmpRoot, "agy"), opencode: path.join(tmpRoot, "opencode") },
        configuredHomes: {},
        options: {}
      }
    });
    const client = new Client({ name: "write-test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // Prime search index so write operations sync into it
      parseToolJson(await client.callTool({ name: "search_agent_resume", arguments: { query: "Initial" } }));

      // 1. create_note in library with title, filename, body, gtdStatus
      const createdNote = parseToolJson(
        await client.callTool({
          name: "create_note",
          arguments: {
            scope: "library",
            title: "Architecture Spec",
            filename: "arch-spec.md",
            body: "Initial design for quantum-widget.",
            gtdStatus: "next"
          }
        })
      );
      assert.equal(createdNote.note.filename, "arch-spec.md");
      assert.equal(createdNote.note.gtdStatus, "next");
      assert.ok(createdNote.note.absPath.endsWith("arch-spec.md"));

      const searchNewNote = parseToolJson(
        await client.callTool({ name: "search_agent_resume", arguments: { query: "quantum-widget" } })
      );
      assert.equal(searchNewNote.total, 1);

      // 2. update_note: patch + optimistic concurrency check + rename + clear GTD
      const conflictRes = await client.callTool({
        name: "update_note",
        arguments: {
          noteId: createdNote.note.noteId,
          mode: "append",
          body: "Should fail",
          expectedUpdatedAtMs: 12345
        }
      });
      assert.equal(conflictRes.isError, true);

      const patchedNote = parseToolJson(
        await client.callTool({
          name: "update_note",
          arguments: {
            noteId: createdNote.note.noteId,
            mode: "patch",
            edits: [{ oldText: "quantum-widget", newText: "hyper-widget" }],
            filename: "arch-spec-v2.md",
            gtdStatus: null,
            expectedUpdatedAtMs: createdNote.note.updatedAtMs
          }
        })
      );
      assert.equal(patchedNote.note.filename, "arch-spec-v2.md");
      assert.equal(patchedNote.note.gtdStatus, undefined);
      assert.equal(patchedNote.frontmatter.id, createdNote.note.noteId);
      assert.equal(patchedNote.frontmatter.scope, "library");

      const readPatched = parseToolJson(
        await client.callTool({ name: "read_note", arguments: { noteId: createdNote.note.noteId } })
      );
      assert.match(readPatched.body, /hyper-widget/);

      // 3. create_task + update_note (append inside task-knowledge, title rename, sessions)
      const createdTask = parseToolJson(
        await client.callTool({
          name: "create_task",
          arguments: {
            title: "Ship MCP Writes",
            body: "Step A: design schema.",
            next: "Implement tools",
            decision: "No delete tools",
            sessions: ["codex:sess-w1"],
            projects: [projectDir],
            gtdStatus: "next"
          }
        })
      );
      assert.equal(createdTask.note.filename, "Ship MCP Writes.md");
      assert.equal(createdTask.note.gtdStatus, "next");

      const updatedTask = parseToolJson(
        await client.callTool({
          name: "update_note",
          arguments: {
            noteId: createdTask.note.noteId,
            mode: "append",
            body: "Step B: add tests.",
            title: "Ship MCP Write Suite",
            next: "Run verification",
            addSessions: ["claude:sess-w2"],
            removeSessions: ["codex:sess-w1"]
          }
        })
      );
      assert.equal(updatedTask.note.filename, "Ship MCP Write Suite.md");
      assert.equal(updatedTask.frontmatter.work, true);
      assert.equal(updatedTask.frontmatter.title, "Ship MCP Write Suite");
      assert.equal(updatedTask.frontmatter.next, "Run verification");
      assert.deepEqual(updatedTask.frontmatter.sessions, ["claude:sess-w2"]);

      const readTask = parseToolJson(
        await client.callTool({ name: "read_note", arguments: { noteId: createdTask.note.noteId } })
      );
      assert.match(readTask.body, /# Ship MCP Write Suite/);
      const endMarkerIdx = readTask.body.indexOf("<!-- agent-resume:end task-knowledge -->");
      const stepBIdx = readTask.body.indexOf("Step B: add tests.");
      assert.ok(stepBIdx > 0 && stepBIdx < endMarkerIdx, "Task append must land inside task-knowledge markers");

      // 4. create_note with parentNoteId + set_note_parent (unlink & re-link & cycle check)
      const childNote = parseToolJson(
        await client.callTool({
          name: "create_note",
          arguments: {
            parentNoteId: createdTask.note.noteId,
            title: "Child Sub-Note",
            body: "Detailed breakdown."
          }
        })
      );
      assert.equal(childNote.parentNoteId, createdTask.note.noteId);

      const unlinked = parseToolJson(
        await client.callTool({
          name: "set_note_parent",
          arguments: { noteId: childNote.note.noteId, parentNoteId: null }
        })
      );
      assert.equal(unlinked.links.parent, null);

      const relinked = parseToolJson(
        await client.callTool({
          name: "set_note_parent",
          arguments: { noteId: childNote.note.noteId, parentNoteId: createdTask.note.noteId }
        })
      );
      assert.equal(relinked.links.parent.parentNoteId, createdTask.note.noteId);

      const selfCycle = await client.callTool({
        name: "set_note_parent",
        arguments: { noteId: createdTask.note.noteId, parentNoteId: createdTask.note.noteId }
      });
      assert.equal(selfCycle.isError, true);

      // 5. move_note + create_note_directory + rename_note_directory
      const movedNote = parseToolJson(
        await client.callTool({
          name: "move_note",
          arguments: {
            noteId: createdNote.note.noteId,
            scope: "project",
            projectPath: projectDir
          }
        })
      );
      assert.equal(movedNote.note.scope, "project");
      assert.equal(movedNote.note.projectPath, projectDir);

      const createdDir = parseToolJson(
        await client.callTool({
          name: "create_note_directory",
          arguments: { parentRelDir: "library", name: "drafts" }
        })
      );
      assert.equal(createdDir.directory.relDir, "library/drafts");

      const dirNote = parseToolJson(
        await client.callTool({
          name: "create_note",
          arguments: { relDir: "library/drafts", title: "Draft One", body: "Draft body." }
        })
      );
      assert.equal(dirNote.note.relDir, "library/drafts");

      const renamedDir = parseToolJson(
        await client.callTool({
          name: "rename_note_directory",
          arguments: { relDir: "library/drafts", newName: "specs" }
        })
      );
      assert.equal(renamedDir.directory.relDir, "library/specs");

      const readAfterDirRename = parseToolJson(
        await client.callTool({ name: "read_note", arguments: { noteId: dirNote.note.noteId } })
      );
      assert.equal(readAfterDirRename.note.relDir, "library/specs");

      // 6. import_notes
      const importSrcDir = path.join(tmpRoot, "external-md");
      await fs.mkdir(path.join(importSrcDir, "guide.assets"), { recursive: true });
      const externalMd = path.join(importSrcDir, "guide.md");
      await fs.writeFile(externalMd, "# Imported Guide\n\nContains nebula-import-token.\n![img](guide.assets/pic.png)\n", "utf8");
      await fs.writeFile(path.join(importSrcDir, "guide.assets", "pic.png"), "fake-png", "utf8");

      const importedRes = parseToolJson(
        await client.callTool({
          name: "import_notes",
          arguments: {
            sourcePaths: [externalMd],
            relDir: "library/specs",
            gtdStatus: "reference"
          }
        })
      );
      assert.equal(importedRes.imported, 1);
      assert.equal(importedRes.skipped, 0);
      assert.equal(importedRes.notes[0].gtdStatus, "reference");
      assert.equal(importedRes.notes[0].relDir, "library/specs");

      const searchImported = parseToolJson(
        await client.callTool({ name: "search_agent_resume", arguments: { query: "nebula-import-token" } })
      );
      assert.equal(searchImported.total, 1);

      // 7. update_session_metadata (must not modify native transcript file)
      const updatedSession = parseToolJson(
        await client.callTool({
          name: "update_session_metadata",
          arguments: {
            provider: "codex",
            sessionId: "sess-w1",
            userTitle: "Custom Renamed Session",
            summary: "Summarized MCP write design.",
            summaryLanguage: "en"
          }
        })
      );
      assert.equal(updatedSession.nativeHistoryModified, false);
      assert.equal(updatedSession.session.title, "Custom Renamed Session");
      assert.equal(updatedSession.session.nativeTitle, "Initial Session Title");
      assert.equal(updatedSession.session.titleOverridden, true);
      assert.equal(updatedSession.session.sessionSummary, "Summarized MCP write design.");
      assert.equal(await fs.readFile(transcriptFile, "utf8"), transcriptOriginal);

      // Clearing userTitle via empty string restores the native title without touching native files
      const restoredSession = parseToolJson(
        await client.callTool({
          name: "update_session_metadata",
          arguments: {
            provider: "codex",
            sessionId: "sess-w1",
            userTitle: ""
          }
        })
      );
      assert.equal(restoredSession.nativeHistoryModified, false);
      assert.equal(restoredSession.session.title, "Initial Session Title");
      assert.equal(restoredSession.session.nativeTitle, undefined);
      assert.equal(restoredSession.session.titleOverridden, undefined);
      assert.equal(await fs.readFile(transcriptFile, "utf8"), transcriptOriginal);

      // Re-apply custom title so downstream assertions see the expected renamed state
      await client.callTool({
        name: "update_session_metadata",
        arguments: {
          provider: "codex",
          sessionId: "sess-w1",
          userTitle: "Custom Renamed Session"
        }
      });

      // 8. update_project
      const updatedProject = parseToolJson(
        await client.callTool({
          name: "update_project",
          arguments: {
            projectPath: projectDir,
            alias: "Alpha Workspace",
            pinned: true
          }
        })
      );
      assert.equal(updatedProject.project.alias, "Alpha Workspace");
      assert.equal(updatedProject.project.pinned, true);

      // 9. list_notes time filtering + sortBy='createdAt' + ISO timestamps + move_note by projectId with auto-created nested subPath
      const listedByCreated = parseToolJson(
        await client.callTool({
          name: "list_notes",
          arguments: {
            createdSince: "1h",
            sortBy: "createdAt"
          }
        })
      );
      assert.ok(listedByCreated.total >= 3);
      assert.ok(typeof listedByCreated.notes[0].createdAtIso === "string" && listedByCreated.notes[0].createdAtIso.includes("T"));
      assert.ok(typeof listedByCreated.notes[0].updatedAtIso === "string" && listedByCreated.notes[0].updatedAtIso.includes("T"));
      assert.ok(listedByCreated.notes[0].createdAtMs >= listedByCreated.notes[listedByCreated.notes.length - 1].createdAtMs);

      const oldPathBeforeMove = dirNote.note.absPath;
      const movedByProjectId = parseToolJson(
        await client.callTool({
          name: "move_note",
          arguments: {
            noteId: dirNote.note.noteId,
            projectId: updatedProject.project.projectId,
            subPath: "work-items/sub"
          }
        })
      );
      assert.equal(movedByProjectId.note.scope, "project");
      assert.equal(movedByProjectId.note.projectPath, projectDir);
      assert.ok(movedByProjectId.note.relDir.endsWith("/work-items/sub"));
      await assert.rejects(() => fs.access(oldPathBeforeMove));
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test("MCP create_agent_plugin writes a pending manifest-only plugin without executing it", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-mcp-plugin-test-"));
  const panelHome = path.join(tmpRoot, "panel-home");
  const dbPath = catalogDbPath(panelHome);
  const idxPath = searchIndexDbPath(panelHome);

  try {
    await ensureExtensionCatalogSchema(dbPath);
    const server = createAgentResumeMcpServer({
      panelHome,
      catalogDbPath: dbPath,
      searchIndexDbPath: idxPath,
      pluginSettings: {
        homes: { agy: path.join(tmpRoot, "agy"), opencode: path.join(tmpRoot, "opencode") },
        configuredHomes: {},
        options: {}
      }
    });
    const client = new Client({ name: "plugin-test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const generated = parseToolJson(
        await client.callTool({
          name: "create_agent_plugin",
          arguments: {
            name: "Loomy Agent",
            label: "Loomy",
            description: "Synthetic MCP-created provider",
            version: "1.2.3",
            aliases: [{ match: "includes", token: "loomy" }],
            home: { settingKey: "loomyHome", defaultPath: "{homeDir}/.loomy", envVar: "LOOMY_HOME" },
            sync: { kind: "jsonl", sessionsSubdir: "sessions" },
            cli: {
              resumeTemplate: "loomy --resume {id}",
              newSessionTemplate: "loomy --cwd {cwd}",
              handoffTemplate: "loomy --handoff {handoffFile} {prompt}"
            },
            capabilities: { sync: true, cli: true }
          }
        })
      );
      assert.equal(generated.status, "pending-approval");
      assert.equal(generated.manifest.id, "loomy-agent");
      assert.equal(generated.manifest.version, "1.2.3");
      for (const file of ["manifest.json", "plugin.cjs"]) {
        await fs.access(path.join(generated.dir, file));
      }
      const writtenManifest = JSON.parse(await fs.readFile(path.join(generated.dir, "manifest.json"), "utf8"));
      const assets = await fs.readdir(path.join(generated.dir, "assets"));
      assert.ok(assets.includes(writtenManifest.icon.file));
      assert.ok(writtenManifest.icon.file.endsWith(".svg"));
      const state = JSON.parse(await fs.readFile(path.join(panelHome, "plugins-state.json"), "utf8"));
      assert.equal(state.plugins?.["loomy-agent"], undefined);
      assert.equal(state.pending["loomy-agent"].version, "1.2.3");
      assert.equal(state.pending["loomy-agent"].reason, "awaiting-approval");
      assert.match(await fs.readFile(path.join(generated.dir, "plugin.cjs"), "utf8"), /module\.exports = \{ manifest, hooks \};/);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
