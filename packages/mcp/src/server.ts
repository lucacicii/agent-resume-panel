import * as fs from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type AgentProvider,
  type CatalogArchiveScope,
  GTD_STATUSES,
  type GtdStatus,
  type NoteOwner,
  type NoteRecord,
  NotesStore,
  absFromRelMdPath,
  archiveNoteDirectories,
  archiveNotes,
  archiveProjectInCatalog,
  archiveSessionsInCatalog,
  clearNotesGtdByStatus,
  clearNotesGtdStatus,
  clearSessionGtdByStatus,
  clearSessionsGtdStatus,
  ensureExtensionCatalogSchema,
  findExistingCatalogSessionKeys,
  getCatalogSessionDetail,
  getNoteById,
  getNoteByRelPath,
  getNoteSubtree,
  getParentLink,
  isArchivableRelDir,
  listAllNoteDirectories,
  listAllNotes,
  listChildLinks,
  listLibraryNotes,
  listProjectNotes,
  listProjects,
  listSessionNotes,
  listTasks,
  normalizeRelDir,
  ownerRelDirWithSubPath,
  parseNoteDocument,
  queryCatalogSessions,
  queryUnifiedSearch,
  readNoteFile,
  readSessionTranscriptText,
  reconcileNotesIndex,
  resolveIndexedProjectId,
  setNotesGtdStatus,
  setSessionsGtdStatus,
  syncSearchIndex,
  unarchiveNoteDirectories,
  unarchiveNotesWithAncestors,
  unarchiveProjectInCatalog,
  unarchiveSessionsInCatalog
} from "@agent-resume/core";
import { z } from "zod";
import type { McpResolvedPaths } from "./config.js";

export const MCP_SERVER_NAME = "agent-resume";
export const MCP_SERVER_VERSION = "0.1.0";

const PROVIDER_VALUES = [
  "codex",
  "claude",
  "agy",
  "grok",
  "opencode",
  "pi",
  "prime",
  "omp",
  "cursor",
  "cursor-ide",
  "alma",
  "chat"
] as const satisfies readonly AgentProvider[];

const GTD_FILTER_VALUES = [...GTD_STATUSES, "untagged", "any-tagged"] as const;
const ARCHIVE_SCOPE_VALUES = ["active", "archived", "all"] as const satisfies readonly CatalogArchiveScope[];

const SessionTargetSchema = z.object({
  provider: z.enum(PROVIDER_VALUES).describe("Agent provider."),
  sessionId: z.string().min(1).describe("Agent session ID.")
});

function collectSessionTargets(input: {
  provider?: AgentProvider;
  sessionId?: string;
  sessions?: Array<{ provider: AgentProvider; sessionId: string }>;
}): { keys: Array<{ provider: AgentProvider; id: string }>; error?: string } {
  const raw: Array<{ provider: AgentProvider; id: string }> = [];
  const hasProvider = input.provider !== undefined;
  const trimmedSessionId = input.sessionId?.trim();
  const hasSessionId = Boolean(trimmedSessionId);
  if (hasProvider !== hasSessionId) {
    return {
      keys: [],
      error: "Both provider and non-empty sessionId are required when specifying a single session."
    };
  }
  if (hasProvider && trimmedSessionId) {
    raw.push({ provider: input.provider!, id: trimmedSessionId });
  }
  for (const item of input.sessions ?? []) {
    const id = item.sessionId.trim();
    if (!id) {
      return { keys: [], error: "Each entry in sessions must include a non-empty sessionId." };
    }
    raw.push({ provider: item.provider, id });
  }
  const deduped = new Map<string, { provider: AgentProvider; id: string }>();
  for (const item of raw) {
    deduped.set(`${item.provider}:${item.id}`, item);
  }
  const keys = [...deduped.values()];
  if (keys.length === 0) {
    return {
      keys: [],
      error: "Provide either { provider, sessionId } or a non-empty sessions array."
    };
  }
  if (keys.length > 200) {
    return {
      keys: [],
      error: "At most 200 sessions can be updated in a single call."
    };
  }
  return { keys };
}

function resolveProjectTargetInput(input: { projectId?: string; projectPath?: string }): string | undefined {
  const id = input.projectId?.trim();
  if (id) {
    return id;
  }
  const dir = input.projectPath?.trim();
  return dir || undefined;
}

async function syncSearchIndexIfPresent(paths: McpResolvedPaths): Promise<void> {
  if (!(await fileExists(paths.searchIndexDbPath))) {
    return;
  }
  await syncSearchIndex({
    catalogDbPath: paths.catalogDbPath,
    indexDbPath: paths.searchIndexDbPath,
    panelHome: paths.panelHome,
    antigravityHome: paths.antigravityHome,
    opencodeHome: paths.opencodeHome,
    almaHome: paths.almaHome
  });
}

function jsonToolResult(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2)
      }
    ]
  };
}

function errorToolResult(message: string) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: message
      }
    ]
  };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function collectNoteIdTargets(input: {
  noteId?: string;
  noteIds?: string[];
}): { ids: string[]; error?: string } {
  const raw: string[] = [];
  if (input.noteId !== undefined) {
    const trimmed = input.noteId.trim();
    if (!trimmed) {
      return { ids: [], error: "noteId must be non-empty when provided." };
    }
    raw.push(trimmed);
  }
  for (const id of input.noteIds ?? []) {
    const trimmed = id.trim();
    if (!trimmed) {
      return { ids: [], error: "Each entry in noteIds must be non-empty." };
    }
    raw.push(trimmed);
  }
  const ids = [...new Set(raw)];
  if (ids.length === 0) {
    return { ids: [], error: "Provide either noteId or a non-empty noteIds array." };
  }
  if (ids.length > 200) {
    return { ids: [], error: "At most 200 notes can be updated in a single call." };
  }
  return { ids };
}

function resolveNoteDirectoryInput(input: {
  relDir?: string;
  scope?: "library" | "project" | "session";
  projectPath?: string;
  provider?: AgentProvider;
  sessionId?: string;
  subPath?: string;
}): { relDir?: string; owner?: NoteOwner; subPath?: string; error?: string } {
  if (input.relDir?.trim()) {
    try {
      return { relDir: normalizeRelDir(input.relDir.trim()) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
  if (!input.scope) {
    return { error: "Provide relDir or scope (library, project, session)." };
  }
  let owner: NoteOwner;
  if (input.scope === "library") {
    owner = { scope: "library" };
  } else if (input.scope === "project") {
    if (!input.projectPath?.trim()) {
      return { error: "projectPath is required when scope='project'." };
    }
    owner = { scope: "project", projectPath: input.projectPath.trim() };
  } else {
    if (!input.provider || !input.sessionId?.trim()) {
      return { error: "provider and sessionId are required when scope='session'." };
    }
    owner = {
      scope: "session",
      provider: input.provider,
      sessionId: input.sessionId.trim(),
      projectPath: input.projectPath?.trim() || undefined
    };
  }
  try {
    return {
      relDir: ownerRelDirWithSubPath(owner, input.subPath),
      owner,
      subPath: input.subPath?.trim() || undefined
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function filterNoteRecords(
  notes: NoteRecord[],
  options: {
    gtdStatus?: GtdStatus | "untagged" | "any-tagged";
    includeArchived?: boolean;
    archiveScope?: CatalogArchiveScope;
    relDir?: string;
    limit?: number;
  }
): NoteRecord[] {
  let filtered = notes;
  const effectiveScope: CatalogArchiveScope =
    options.archiveScope ?? (options.includeArchived ? "all" : "active");
  if (effectiveScope === "active") {
    filtered = filtered.filter((n) => n.archivedAtMs === undefined);
  } else if (effectiveScope === "archived") {
    filtered = filtered.filter((n) => n.archivedAtMs !== undefined);
  }
  if (options.relDir) {
    const cleanDir = normalizeRelDir(options.relDir);
    filtered = filtered.filter(
      (n) => n.relDir === cleanDir || n.relDir.startsWith(`${cleanDir}/`)
    );
  }
  if (options.gtdStatus === "untagged") {
    filtered = filtered.filter((n) => !n.gtdStatus);
  } else if (options.gtdStatus === "any-tagged") {
    filtered = filtered.filter((n) => Boolean(n.gtdStatus));
  } else if (options.gtdStatus) {
    filtered = filtered.filter((n) => n.gtdStatus === options.gtdStatus);
  }
  const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
  return filtered.slice(0, limit);
}

export function createAgentResumeMcpServer(paths: McpResolvedPaths): McpServer {
  const server = new McpServer({
    name: MCP_SERVER_NAME,
    version: MCP_SERVER_VERSION
  });

  server.registerTool(
    "search_agent_resume",
    {
      title: "Search Notes & Agent Sessions",
      description:
        "Full-text and fuzzy search across Agent Resume Panel coding sessions, ACP chats, and Markdown notes/tasks.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Search keywords (empty returns most recently updated items)."),
        types: z
          .array(z.enum(["session", "acp", "note"]))
          .optional()
          .describe("Document columns to search. Defaults to all: ['session', 'acp', 'note']."),
        projectPath: z
          .string()
          .optional()
          .describe("Optional project directory path to filter results."),
        gtdStatus: z
          .enum(GTD_FILTER_VALUES)
          .optional()
          .describe("Optional GTD status filter (e.g. inbox, next, waiting, done, untagged)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max results per column (default 20)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset per column.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ query, types, projectPath, gtdStatus, limit, offset }) => {
      const hasCatalog = await fileExists(paths.catalogDbPath);
      if (!hasCatalog) {
        return jsonToolResult({
          warning: `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`,
          sessions: { items: [], total: 0, hasMore: false },
          acp: { items: [], total: 0, hasMore: false },
          notes: { items: [], total: 0, hasMore: false }
        });
      }

      const hasSearchIndex = await fileExists(paths.searchIndexDbPath);
      if (!hasSearchIndex) {
        await ensureExtensionCatalogSchema(paths.catalogDbPath);
        await syncSearchIndex({
          catalogDbPath: paths.catalogDbPath,
          indexDbPath: paths.searchIndexDbPath,
          panelHome: paths.panelHome,
          antigravityHome: paths.antigravityHome,
          opencodeHome: paths.opencodeHome,
          almaHome: paths.almaHome
        });
      }

      const page = { limit: limit ?? 20, offset: offset ?? 0 };
      const result = await queryUnifiedSearch({
        indexDbPath: paths.searchIndexDbPath,
        query: query ?? "",
        columns: types,
        projectScope: projectPath?.trim() ? { projectPath: projectPath.trim() } : undefined,
        gtdFilter: gtdStatus ?? null,
        sessionsPage: page,
        acpPage: page,
        notesPage: page
      });

      return jsonToolResult(result);
    }
  );

  server.registerTool(
    "list_notes",
    {
      title: "List Notes & Tasks",
      description:
        "List Agent Resume Panel Markdown notes or GTD tasks filtered by scope (library/project/session), project path, session, or GTD status.",
      inputSchema: {
        scope: z
          .enum(["all", "library", "project", "session"])
          .optional()
          .describe("Note scope filter (default 'all')."),
        projectPath: z
          .string()
          .optional()
          .describe("Project path (required when scope='project', optional filter otherwise)."),
        provider: z
          .enum(PROVIDER_VALUES)
          .optional()
          .describe("Session provider when querying session-scoped notes."),
        sessionId: z
          .string()
          .optional()
          .describe("Session ID when querying session-scoped notes."),
        gtdStatus: z.enum(GTD_FILTER_VALUES).optional().describe("Optional GTD status filter."),
        tasksOnly: z
          .boolean()
          .optional()
          .describe("When true, return only task notes (frontmatter work: true)."),
        relDir: z
          .string()
          .optional()
          .describe("Optional relative directory prefix under notes/ (e.g. 'library/specs')."),
        includeArchived: z
          .boolean()
          .optional()
          .describe("Legacy flag: when true and archiveScope is omitted, includes archived notes ('all')."),
        archiveScope: z
          .enum(ARCHIVE_SCOPE_VALUES)
          .optional()
          .describe("Filter by note archive status: 'active' (default), 'archived', or 'all'."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Max notes to return (default 50).")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ scope, projectPath, provider, sessionId, gtdStatus, tasksOnly, relDir, includeArchived, archiveScope, limit }) => {
      if (!(await fileExists(paths.catalogDbPath))) {
        return jsonToolResult({ notes: [], total: 0 });
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      let notes: NoteRecord[];
      if (tasksOnly) {
        notes = await listTasks(paths.catalogDbPath);
        if (scope && scope !== "all") {
          notes = notes.filter((n) => n.scope === scope);
        }
        if (projectPath?.trim()) {
          const target = projectPath.trim();
          notes = notes.filter(
            (n) =>
              n.projectPath === target ||
              n.work?.primaryProject === target ||
              Boolean(n.work?.projects?.includes(target))
          );
        }
      } else if (scope === "library") {
        notes = await listLibraryNotes(paths.catalogDbPath);
      } else if (scope === "project") {
        if (!projectPath?.trim()) {
          return errorToolResult("projectPath is required when scope='project'.");
        }
        notes = await listProjectNotes(paths.catalogDbPath, projectPath.trim());
      } else if (scope === "session") {
        if (!provider || !sessionId?.trim()) {
          return errorToolResult("provider and sessionId are required when scope='session'.");
        }
        notes = await listSessionNotes(paths.catalogDbPath, provider, sessionId.trim());
      } else {
        notes = await listAllNotes(paths.catalogDbPath, 500);
        if (projectPath?.trim()) {
          const target = projectPath.trim();
          notes = notes.filter((n) => n.projectPath === target || n.projectPath?.startsWith(`${target}/`));
        }
        if (provider) {
          notes = notes.filter((n) => n.provider === provider);
        }
        if (sessionId?.trim()) {
          notes = notes.filter((n) => n.agentSessionId === sessionId.trim());
        }
      }

      let normalizedRelDir: string | undefined;
      if (relDir?.trim()) {
        try {
          normalizedRelDir = normalizeRelDir(relDir.trim());
        } catch (error) {
          return errorToolResult(error instanceof Error ? error.message : String(error));
        }
      }

      const filtered = filterNoteRecords(notes, {
        gtdStatus,
        includeArchived,
        archiveScope,
        relDir: normalizedRelDir,
        limit
      });
      return jsonToolResult({
        total: filtered.length,
        notes: filtered.map((note) => ({
          ...note,
          absPath: absFromRelMdPath(paths.panelHome, note.relMdPath)
        }))
      });
    }
  );

  server.registerTool(
    "read_note",
    {
      title: "Read Note Content",
      description:
        "Read full Markdown content, parsed frontmatter, and parent/child note links for a note by noteId or relMdPath.",
      inputSchema: {
        noteId: z.string().optional().describe("Note UUID."),
        relMdPath: z
          .string()
          .optional()
          .describe("Relative Markdown path under panelHome (e.g. notes/library/xxx.md).")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ noteId, relMdPath }) => {
      if (!noteId?.trim() && !relMdPath?.trim()) {
        return errorToolResult("Provide either noteId or relMdPath.");
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(`Catalog database not found at ${paths.catalogDbPath}.`);
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const note = noteId?.trim()
        ? await getNoteById(paths.catalogDbPath, noteId.trim())
        : await getNoteByRelPath(paths.catalogDbPath, relMdPath!.trim());
      if (!note) {
        return errorToolResult("Note not found.");
      }

      const absPath = absFromRelMdPath(paths.panelHome, note.relMdPath);
      const rawContent = await readNoteFile(absPath);
      const parsed = parseNoteDocument(rawContent);
      const [parentLink, childLinks, subtree] = await Promise.all([
        getParentLink(paths.catalogDbPath, note.noteId),
        listChildLinks(paths.catalogDbPath, note.noteId),
        getNoteSubtree(paths.catalogDbPath, note.noteId)
      ]);

      return jsonToolResult({
        note: {
          ...note,
          absPath
        },
        frontmatter: parsed.frontmatter,
        body: parsed.body,
        rawContent,
        links: {
          parent: parentLink ?? null,
          children: childLinks,
          subtree
        }
      });
    }
  );

  server.registerTool(
    "list_sessions",
    {
      title: "List Agent Sessions",
      description:
        "List indexed coding agent sessions (Codex, Claude Code, Antigravity, Cursor, OpenCode, Grok, Pi, Prime, OMP, ACP Chat) with filtering.",
      inputSchema: {
        provider: z.enum(PROVIDER_VALUES).optional().describe("Filter by agent provider."),
        projectPath: z.string().optional().describe("Filter by project path."),
        gtdStatus: z.enum(GTD_FILTER_VALUES).optional().describe("Filter by session GTD status."),
        search: z
          .string()
          .optional()
          .describe("Substring filter against session title, summary, project path, branch, or ID."),
        includeArchived: z
          .boolean()
          .optional()
          .describe("Include provider-native archived sessions such as Codex/Cursor native archive flags (default true)."),
        archiveScope: z
          .enum(ARCHIVE_SCOPE_VALUES)
          .optional()
          .describe("Filter by Agent Resume Panel archive status: 'active' (default), 'archived', or 'all'."),
        limit: z.number().int().min(1).max(200).optional().describe("Page size (default 30)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset (default 0).")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ provider, projectPath, gtdStatus, search, includeArchived, archiveScope, limit, offset }) => {
      if (!(await fileExists(paths.catalogDbPath))) {
        return jsonToolResult({ sessions: [], total: 0, hasMore: false });
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const result = await queryCatalogSessions(paths.catalogDbPath, {
        provider,
        projectPath,
        gtdStatus,
        search,
        includeArchived,
        archiveScope: archiveScope ?? "active",
        limit,
        offset
      });
      return jsonToolResult(result);
    }
  );

  server.registerTool(
    "get_session",
    {
      title: "Get Session Detail & Transcript",
      description:
        "Fetch metadata, linked notes, and conversation transcript text for a specific session.",
      inputSchema: {
        provider: z.enum(PROVIDER_VALUES).describe("Agent provider (e.g. codex, claude, agy, chat)."),
        sessionId: z.string().min(1).describe("Session ID."),
        includeTranscript: z
          .boolean()
          .optional()
          .describe("Whether to load conversation transcript text (default true)."),
        maxChars: z
          .number()
          .int()
          .min(500)
          .max(512_000)
          .optional()
          .describe("Max transcript characters to return (default 32000).")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ provider, sessionId, includeTranscript, maxChars }) => {
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(`Catalog database not found at ${paths.catalogDbPath}.`);
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const detail = await getCatalogSessionDetail(paths.catalogDbPath, provider, sessionId);
      if (!detail) {
        return errorToolResult(`Session not found: ${provider}:${sessionId}`);
      }

      const linkedNotes = await listSessionNotes(paths.catalogDbPath, provider, sessionId);
      const transcript =
        includeTranscript === false
          ? undefined
          : await readSessionTranscriptText({
              panelHome: paths.panelHome,
              antigravityHome: paths.antigravityHome,
              provider,
              sessionId,
              transcriptRefsRaw: detail.transcriptRefsRaw,
              maxChars
            });

      return jsonToolResult({
        session: detail.session,
        transcriptKind: detail.transcriptKind,
        linkedNotes: linkedNotes.map((n) => ({
          ...n,
          absPath: absFromRelMdPath(paths.panelHome, n.relMdPath)
        })),
        transcript
      });
    }
  );

  server.registerTool(
    "list_projects",
    {
      title: "List Indexed Projects",
      description:
        "List logical projects tracked by Agent Resume Panel along with aliases, paths, and session counts.",
      inputSchema: {
        includeHidden: z
          .boolean()
          .optional()
          .describe("Legacy flag: when true and archiveScope is omitted, lists all projects ('all')."),
        archiveScope: z
          .enum(ARCHIVE_SCOPE_VALUES)
          .optional()
          .describe("Filter by panel project archive status: 'active' (default), 'archived', or 'all'.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ includeHidden, archiveScope }) => {
      if (!(await fileExists(paths.catalogDbPath))) {
        return jsonToolResult({ total: 0, projects: [] });
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);
      const effectiveScope: CatalogArchiveScope = archiveScope ?? (includeHidden ? "all" : "active");
      const projects = await listProjects(paths.catalogDbPath, {
        includeHidden: includeHidden ?? false,
        archiveScope: effectiveScope
      });
      return jsonToolResult({ total: projects.length, projects });
    }
  );

  async function resolveCatalogSessions(keys: Array<{ provider: AgentProvider; id: string }>) {
    const matched = await findExistingCatalogSessionKeys(paths.catalogDbPath, keys);
    const matchedSet = new Set(matched.map((item) => `${item.provider}:${item.id}`));
    const notFound = keys
      .filter((item) => !matchedSet.has(`${item.provider}:${item.id}`))
      .map((item) => ({ provider: item.provider, sessionId: item.id }));
    return { matched, notFound };
  }

  async function resolveCatalogNotes(ids: readonly string[]) {
    const existingIds: string[] = [];
    const notFound: string[] = [];
    for (const id of ids) {
      const note = await getNoteById(paths.catalogDbPath, id);
      if (note) {
        existingIds.push(note.noteId);
      } else {
        notFound.push(id);
      }
    }
    return { existingIds, notFound };
  }

  async function runSessionArchiveMutation(
    mode: "archive" | "unarchive",
    input: {
      provider?: AgentProvider;
      sessionId?: string;
      sessions?: Array<{ provider: AgentProvider; sessionId: string }>;
    }
  ) {
    const collected = collectSessionTargets(input);
    if (collected.error) {
      return errorToolResult(collected.error);
    }
    if (!(await fileExists(paths.catalogDbPath))) {
      return errorToolResult(
        `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
      );
    }
    await ensureExtensionCatalogSchema(paths.catalogDbPath);

    const { matched, notFound } = await resolveCatalogSessions(collected.keys);

    const changedCount =
      matched.length === 0
        ? 0
        : mode === "archive"
          ? await archiveSessionsInCatalog(paths.catalogDbPath, matched)
          : await unarchiveSessionsInCatalog(paths.catalogDbPath, matched);

    if (matched.length > 0) {
      await syncSearchIndexIfPresent(paths);
    }

    if (mode === "archive") {
      return jsonToolResult({
        archivedCount: changedCount,
        matchedCount: matched.length,
        notFound,
        nativeHistoryDeleted: false
      });
    }
    return jsonToolResult({
      unarchivedCount: changedCount,
      matchedCount: matched.length,
      notFound
    });
  }

  server.registerTool(
    "archive_session",
    {
      title: "Archive Agent Sessions",
      description:
        "Hide one or more indexed sessions from recent session lists in Agent Resume Panel without deleting native agent transcripts or files.",
      inputSchema: {
        provider: z.enum(PROVIDER_VALUES).optional().describe("Provider for single-session archive."),
        sessionId: z.string().optional().describe("Session ID for single-session archive."),
        sessions: z
          .array(SessionTargetSchema)
          .max(200)
          .optional()
          .describe("Batch of { provider, sessionId } pairs to archive (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => runSessionArchiveMutation("archive", input)
  );

  server.registerTool(
    "unarchive_session",
    {
      title: "Unarchive Agent Sessions",
      description:
        "Restore one or more archived sessions back to active session lists (also restores their parent project if archived).",
      inputSchema: {
        provider: z.enum(PROVIDER_VALUES).optional().describe("Provider for single-session restore."),
        sessionId: z.string().optional().describe("Session ID for single-session restore."),
        sessions: z
          .array(SessionTargetSchema)
          .max(200)
          .optional()
          .describe("Batch of { provider, sessionId } pairs to unarchive (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => runSessionArchiveMutation("unarchive", input)
  );

  server.registerTool(
    "archive_project",
    {
      title: "Archive Indexed Project",
      description:
        "Archive an indexed project and its sessions in Agent Resume Panel without deleting any native history files. Automatically unarchives when a new session appears from the same project directory.",
      inputSchema: {
        projectId: z.string().optional().describe("Logical project ID (e.g. 'proj_...')."),
        projectPath: z.string().optional().describe("Indexed project directory path.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => {
      const target = resolveProjectTargetInput(input);
      if (!target) {
        return errorToolResult("Provide either projectId or projectPath.");
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const resolvedProjectId = await resolveIndexedProjectId(paths.catalogDbPath, target);
      if (!resolvedProjectId) {
        return errorToolResult(`Indexed project not found for '${target}'.`);
      }

      const result = await archiveProjectInCatalog(paths.catalogDbPath, resolvedProjectId);
      await syncSearchIndexIfPresent(paths);

      return jsonToolResult({
        projectId: result.projectId,
        archivedSessions: result.archivedSessions,
        nativeHistoryDeleted: false,
        autoUnarchiveOnNewSession: true
      });
    }
  );

  server.registerTool(
    "unarchive_project",
    {
      title: "Unarchive Indexed Project",
      description:
        "Restore an archived project in Agent Resume Panel and optionally restore its archived sessions.",
      inputSchema: {
        projectId: z.string().optional().describe("Logical project ID (e.g. 'proj_...')."),
        projectPath: z.string().optional().describe("Indexed project directory path."),
        restoreSessions: z
          .boolean()
          .optional()
          .describe("Also restore archived sessions under this project (default true).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => {
      const target = resolveProjectTargetInput(input);
      if (!target) {
        return errorToolResult("Provide either projectId or projectPath.");
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const resolvedProjectId = await resolveIndexedProjectId(paths.catalogDbPath, target);
      if (!resolvedProjectId) {
        return errorToolResult(`Indexed project not found for '${target}'.`);
      }

      const restoreSessions = input.restoreSessions ?? true;
      const result = await unarchiveProjectInCatalog(paths.catalogDbPath, resolvedProjectId, {
        restoreSessions
      });
      await syncSearchIndexIfPresent(paths);

      return jsonToolResult({
        projectId: result.projectId,
        unarchivedSessions: result.unarchivedSessions,
        restoreSessions
      });
    }
  );

  server.registerTool(
    "list_note_directories",
    {
      title: "List Note Directories",
      description:
        "List indexed note directories (project folders, session folders, and custom nested subdirectories) with archive state.",
      inputSchema: {
        scope: z
          .enum(["all", "library", "project", "session"])
          .optional()
          .describe("Directory scope filter (default 'all')."),
        relDir: z
          .string()
          .optional()
          .describe("Filter to directories at or under a relative directory path under notes/."),
        projectPath: z.string().optional().describe("Filter by project path."),
        provider: z.enum(PROVIDER_VALUES).optional().describe("Filter by session provider."),
        sessionId: z.string().optional().describe("Filter by session ID."),
        archiveScope: z
          .enum(ARCHIVE_SCOPE_VALUES)
          .optional()
          .describe("Filter by directory archive status: 'active' (default), 'archived', or 'all'.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ scope, relDir, projectPath, provider, sessionId, archiveScope }) => {
      if (!(await fileExists(paths.catalogDbPath))) {
        return jsonToolResult({ total: 0, directories: [] });
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      let dirs = await listAllNoteDirectories(paths.catalogDbPath);
      if (dirs.length === 0) {
        await reconcileNotesIndex(paths.catalogDbPath, paths.panelHome);
        dirs = await listAllNoteDirectories(paths.catalogDbPath);
      }

      const effectiveScope: CatalogArchiveScope = archiveScope ?? "active";
      if (effectiveScope === "active") {
        dirs = dirs.filter((d) => d.archivedAtMs === undefined);
      } else if (effectiveScope === "archived") {
        dirs = dirs.filter((d) => d.archivedAtMs !== undefined);
      }
      if (scope && scope !== "all") {
        dirs = dirs.filter((d) => d.scope === scope);
      }
      if (relDir?.trim()) {
        let clean: string;
        try {
          clean = normalizeRelDir(relDir.trim());
        } catch (error) {
          return errorToolResult(error instanceof Error ? error.message : String(error));
        }
        dirs = dirs.filter((d) => d.relDir === clean || d.relDir.startsWith(`${clean}/`));
      }
      if (projectPath?.trim()) {
        const target = projectPath.trim();
        dirs = dirs.filter((d) => d.projectPath === target || d.projectPath?.startsWith(`${target}/`));
      }
      if (provider) {
        dirs = dirs.filter((d) => d.provider === provider);
      }
      if (sessionId?.trim()) {
        dirs = dirs.filter((d) => d.agentSessionId === sessionId.trim());
      }

      return jsonToolResult({ total: dirs.length, directories: dirs });
    }
  );

  server.registerTool(
    "create_note_directory",
    {
      title: "Create Note Directory",
      description:
        "Create a custom nested subdirectory inside library, a project note directory, a session note directory, or an existing directory. Auto-unarchives archived ancestor directories.",
      inputSchema: {
        name: z.string().min(1).describe("New folder name (single directory segment)."),
        parentRelDir: z
          .string()
          .optional()
          .describe("Existing parent relative directory under notes/ (e.g. 'library', 'library/specs')."),
        scope: z
          .enum(["library", "project", "session"])
          .optional()
          .describe("Owner scope when parentRelDir is omitted."),
        projectPath: z.string().optional().describe("Project path when scope='project'."),
        provider: z.enum(PROVIDER_VALUES).optional().describe("Session provider when scope='session'."),
        sessionId: z.string().optional().describe("Session ID when scope='session'."),
        subPath: z.string().optional().describe("Optional nested subpath under the owner directory.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async ({ name, parentRelDir: parentRelInput, scope, projectPath, provider, sessionId, subPath }) => {
      await ensureExtensionCatalogSchema(paths.catalogDbPath);
      const store = new NotesStore(paths.catalogDbPath, paths.panelHome);
      await store.initialize();

      const resolved = resolveNoteDirectoryInput({
        relDir: parentRelInput,
        scope,
        projectPath,
        provider,
        sessionId,
        subPath
      });
      if (resolved.error || !resolved.relDir) {
        return errorToolResult(resolved.error ?? "Invalid parent directory.");
      }

      try {
        const created = await store.createDirectory(
          resolved.owner && !resolved.subPath ? resolved.owner : { relDir: resolved.relDir },
          name
        );
        return jsonToolResult({ directory: created });
      } catch (error) {
        return errorToolResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  async function runNoteArchiveMutation(
    mode: "archive" | "unarchive",
    input: { noteId?: string; noteIds?: string[] }
  ) {
    const collected = collectNoteIdTargets(input);
    if (collected.error) {
      return errorToolResult(collected.error);
    }
    if (!(await fileExists(paths.catalogDbPath))) {
      return errorToolResult(
        `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
      );
    }
    await ensureExtensionCatalogSchema(paths.catalogDbPath);

    const { existingIds, notFound } = await resolveCatalogNotes(collected.ids);

    if (mode === "archive") {
      if (existingIds.length > 0) {
        await archiveNotes(paths.catalogDbPath, existingIds);
        await syncSearchIndexIfPresent(paths);
      }
      return jsonToolResult({
        archivedCount: existingIds.length,
        notFound,
        markdownFilesDeleted: false
      });
    }

    let unarchivedDirs: string[] = [];
    if (existingIds.length > 0) {
      const res = await unarchiveNotesWithAncestors(paths.catalogDbPath, existingIds);
      unarchivedDirs = res.unarchivedDirs;
      await syncSearchIndexIfPresent(paths);
    }
    return jsonToolResult({
      unarchivedCount: existingIds.length,
      unarchivedDirectories: unarchivedDirs,
      notFound
    });
  }

  server.registerTool(
    "archive_note",
    {
      title: "Archive Notes",
      description:
        "Archive one or more Markdown notes by noteId without deleting files on disk. Archived notes are excluded from default lists and search.",
      inputSchema: {
        noteId: z.string().optional().describe("Single note UUID to archive."),
        noteIds: z.array(z.string()).max(200).optional().describe("Batch of note UUIDs to archive (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => runNoteArchiveMutation("archive", input)
  );

  server.registerTool(
    "unarchive_note",
    {
      title: "Unarchive Notes",
      description:
        "Restore one or more archived notes back to active lists (also unarchives any archived ancestor note directories).",
      inputSchema: {
        noteId: z.string().optional().describe("Single note UUID to restore."),
        noteIds: z.array(z.string()).max(200).optional().describe("Batch of note UUIDs to restore (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => runNoteArchiveMutation("unarchive", input)
  );

  server.registerTool(
    "archive_note_directory",
    {
      title: "Archive Note Directory",
      description:
        "Archive a note directory (project folder, session folder, or custom subdirectory) along with its nested subdirectories and existing notes without deleting files on disk.",
      inputSchema: {
        relDir: z.string().optional().describe("Relative directory under notes/ (e.g. 'library/specs')."),
        scope: z.enum(["library", "project", "session"]).optional().describe("Owner scope when relDir is omitted."),
        projectPath: z.string().optional().describe("Project path when scope='project'."),
        provider: z.enum(PROVIDER_VALUES).optional().describe("Session provider when scope='session'."),
        sessionId: z.string().optional().describe("Session ID when scope='session'."),
        subPath: z.string().optional().describe("Optional nested subpath under the owner directory.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => {
      const resolved = resolveNoteDirectoryInput(input);
      if (resolved.error || !resolved.relDir) {
        return errorToolResult(resolved.error ?? "Invalid note directory.");
      }
      if (!isArchivableRelDir(resolved.relDir)) {
        return errorToolResult(`Directory '${resolved.relDir}' cannot be archived.`);
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const res = await archiveNoteDirectories(paths.catalogDbPath, [resolved.relDir]);
      await syncSearchIndexIfPresent(paths);
      return jsonToolResult({
        relDir: resolved.relDir,
        archivedDirectories: res.archivedDirs,
        archivedNoteIds: res.archivedNoteIds,
        markdownFilesDeleted: false
      });
    }
  );

  server.registerTool(
    "unarchive_note_directory",
    {
      title: "Unarchive Note Directory",
      description:
        "Restore an archived note directory along with its archived ancestors, nested subdirectories, and archived notes inside it.",
      inputSchema: {
        relDir: z.string().optional().describe("Relative directory under notes/ (e.g. 'library/specs')."),
        scope: z.enum(["library", "project", "session"]).optional().describe("Owner scope when relDir is omitted."),
        projectPath: z.string().optional().describe("Project path when scope='project'."),
        provider: z.enum(PROVIDER_VALUES).optional().describe("Session provider when scope='session'."),
        sessionId: z.string().optional().describe("Session ID when scope='session'."),
        subPath: z.string().optional().describe("Optional nested subpath under the owner directory.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => {
      const resolved = resolveNoteDirectoryInput(input);
      if (resolved.error || !resolved.relDir) {
        return errorToolResult(resolved.error ?? "Invalid note directory.");
      }
      if (!isArchivableRelDir(resolved.relDir)) {
        return errorToolResult(`Directory '${resolved.relDir}' cannot be unarchived.`);
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const res = await unarchiveNoteDirectories(paths.catalogDbPath, [resolved.relDir]);
      await syncSearchIndexIfPresent(paths);
      return jsonToolResult({
        relDir: resolved.relDir,
        unarchivedDirectories: res.unarchivedDirs,
        unarchivedNoteIds: res.unarchivedNoteIds
      });
    }
  );

  server.registerTool(
    "set_session_gtd_status",
    {
      title: "Set Session GTD Status",
      description:
        "Assign a GTD status (inbox, next, waiting, someday, reference, done) to one or more CLI agent sessions without modifying native session transcripts. ACP chat sessions ('chat') are not supported.",
      inputSchema: {
        status: z.enum(GTD_STATUSES).describe("Target GTD status."),
        provider: z.enum(PROVIDER_VALUES).optional().describe("Provider for single-session update."),
        sessionId: z.string().optional().describe("Session ID for single-session update."),
        sessions: z
          .array(SessionTargetSchema)
          .max(200)
          .optional()
          .describe("Batch of { provider, sessionId } pairs to update (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ status, provider, sessionId, sessions }) => {
      const collected = collectSessionTargets({ provider, sessionId, sessions });
      if (collected.error) {
        return errorToolResult(collected.error);
      }
      if (collected.keys.some((item) => item.provider === "chat")) {
        return errorToolResult("ACP chat sessions ('chat') do not support GTD status tags.");
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const { matched, notFound } = await resolveCatalogSessions(collected.keys);

      const updatedCount =
        matched.length > 0 ? await setSessionsGtdStatus(paths.catalogDbPath, matched, status) : 0;
      if (matched.length > 0) {
        await syncSearchIndexIfPresent(paths);
      }

      return jsonToolResult({
        status,
        updatedCount,
        matchedCount: matched.length,
        notFound
      });
    }
  );

  server.registerTool(
    "clear_session_gtd_status",
    {
      title: "Clear Session GTD Status",
      description:
        "Clear GTD status tags either on specific sessions ({ provider, sessionId } or sessions[]) or in bulk for all sessions with a given GTD status (e.g. status='done', optionally scoped to projectPath). Never deletes native sessions.",
      inputSchema: {
        status: z
          .enum(GTD_STATUSES)
          .optional()
          .describe("Bulk-clear all sessions with this GTD status (e.g. 'done'). Mutually exclusive with session targets."),
        projectPath: z
          .string()
          .optional()
          .describe("Optional project directory filter when clearing by status."),
        provider: z.enum(PROVIDER_VALUES).optional().describe("Provider for single-session clear."),
        sessionId: z.string().optional().describe("Session ID for single-session clear."),
        sessions: z
          .array(SessionTargetSchema)
          .max(200)
          .optional()
          .describe("Batch of { provider, sessionId } pairs to clear (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ status, projectPath, provider, sessionId, sessions }) => {
      const hasTargetInput =
        provider !== undefined || sessionId !== undefined || (sessions !== undefined && sessions.length > 0);
      if (status !== undefined && hasTargetInput) {
        return errorToolResult(
          "Provide either { status } (with optional projectPath) or { provider, sessionId } / sessions, not both."
        );
      }
      if (status === undefined && projectPath?.trim()) {
        return errorToolResult("projectPath can only be used together with status.");
      }

      if (status !== undefined) {
        if (!(await fileExists(paths.catalogDbPath))) {
          return errorToolResult(
            `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
          );
        }
        await ensureExtensionCatalogSchema(paths.catalogDbPath);
        const clearedCount = await clearSessionGtdByStatus(paths.catalogDbPath, status, projectPath);
        if (clearedCount > 0) {
          await syncSearchIndexIfPresent(paths);
        }
        return jsonToolResult({
          mode: "byStatus",
          status,
          projectPath: projectPath?.trim() || null,
          clearedCount
        });
      }

      const collected = collectSessionTargets({ provider, sessionId, sessions });
      if (collected.error) {
        return errorToolResult(collected.error);
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const { matched, notFound } = await resolveCatalogSessions(collected.keys);

      const clearedCount =
        matched.length > 0 ? await clearSessionsGtdStatus(paths.catalogDbPath, matched) : 0;
      if (clearedCount > 0) {
        await syncSearchIndexIfPresent(paths);
      }

      return jsonToolResult({
        mode: "targets",
        clearedCount,
        matchedCount: matched.length,
        notFound
      });
    }
  );

  server.registerTool(
    "set_note_gtd_status",
    {
      title: "Set Note GTD Status",
      description:
        "Assign a GTD status (inbox, next, waiting, someday, reference, done) to one or more Markdown notes by noteId without modifying note files on disk.",
      inputSchema: {
        status: z.enum(GTD_STATUSES).describe("Target GTD status."),
        noteId: z.string().optional().describe("Single note UUID to update."),
        noteIds: z.array(z.string()).max(200).optional().describe("Batch of note UUIDs to update (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ status, noteId, noteIds }) => {
      const collected = collectNoteIdTargets({ noteId, noteIds });
      if (collected.error) {
        return errorToolResult(collected.error);
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const { existingIds, notFound } = await resolveCatalogNotes(collected.ids);

      const updatedCount =
        existingIds.length > 0 ? await setNotesGtdStatus(paths.catalogDbPath, existingIds, status) : 0;
      if (existingIds.length > 0) {
        await syncSearchIndexIfPresent(paths);
      }

      return jsonToolResult({
        status,
        updatedCount,
        notFound
      });
    }
  );

  server.registerTool(
    "clear_note_gtd_status",
    {
      title: "Clear Note GTD Status",
      description:
        "Clear GTD status tags either on specific notes (noteId / noteIds) or in bulk for all notes with a given GTD status (e.g. status='done'). Never modifies Markdown files on disk.",
      inputSchema: {
        status: z
          .enum(GTD_STATUSES)
          .optional()
          .describe("Bulk-clear all notes with this GTD status (e.g. 'done'). Mutually exclusive with noteId/noteIds."),
        noteId: z.string().optional().describe("Single note UUID to clear."),
        noteIds: z.array(z.string()).max(200).optional().describe("Batch of note UUIDs to clear (up to 200).")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async ({ status, noteId, noteIds }) => {
      const hasTargetInput = noteId !== undefined || (noteIds !== undefined && noteIds.length > 0);
      if (status !== undefined && hasTargetInput) {
        return errorToolResult("Provide either { status } or noteId / noteIds, not both.");
      }

      if (status !== undefined) {
        if (!(await fileExists(paths.catalogDbPath))) {
          return errorToolResult(
            `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
          );
        }
        await ensureExtensionCatalogSchema(paths.catalogDbPath);
        const clearedCount = await clearNotesGtdByStatus(paths.catalogDbPath, status);
        if (clearedCount > 0) {
          await syncSearchIndexIfPresent(paths);
        }
        return jsonToolResult({
          mode: "byStatus",
          status,
          clearedCount
        });
      }

      const collected = collectNoteIdTargets({ noteId, noteIds });
      if (collected.error) {
        return errorToolResult(collected.error);
      }
      if (!(await fileExists(paths.catalogDbPath))) {
        return errorToolResult(
          `Catalog database not found at ${paths.catalogDbPath}. Open Agent Resume Panel once or verify panelHome.`
        );
      }
      await ensureExtensionCatalogSchema(paths.catalogDbPath);

      const { existingIds, notFound } = await resolveCatalogNotes(collected.ids);

      const clearedCount =
        existingIds.length > 0 ? await clearNotesGtdStatus(paths.catalogDbPath, existingIds) : 0;
      if (clearedCount > 0) {
        await syncSearchIndexIfPresent(paths);
      }

      return jsonToolResult({
        mode: "targets",
        clearedCount,
        matchedCount: existingIds.length,
        notFound
      });
    }
  );

  return server;
}
