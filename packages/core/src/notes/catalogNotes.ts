import type { AgentProvider } from "../catalog/types";
import { sessionGtdKey } from "../gtd/store";
import { isGtdStatus, type GtdStatus } from "../gtd/types";
import { normalizeProjectPath } from "../pathUtils";
import { escapeSqlLiteral, runSqlite, runSqliteJson } from "../sqlite";
import { parseStringListJson } from "./work";
import type { NoteWorkFields } from "./frontmatter";
import { normalizeRelDir, noteRelMdPathInDir, type NoteScope } from "./paths";

export interface NoteRecord {
  noteId: string;
  scope: NoteScope;
  provider?: string;
  agentSessionId?: string;
  projectPath?: string;
  filename: string;
  relDir: string;
  relMdPath: string;
  title?: string;
  contentPreview?: string;
  createdAtMs: number;
  updatedAtMs: number;
  fsMtimeMs?: number;
  gtdStatus?: GtdStatus;
  /** Present only for archived notes; the archive timestamp in ms. */
  archivedAtMs?: number;
  /** Present only on tasks (front-matter `work: true`). */
  work?: NoteWorkFields;
}

export interface NoteDirectoryRecord {
  relDir: string;
  scope: NoteScope;
  ownerRelDir: string;
  parentRelDir?: string;
  name: string;
  provider?: string;
  agentSessionId?: string;
  projectPath?: string;
  createdAtMs: number;
  updatedAtMs: number;
  /** Present only for archived directories; the archive timestamp in ms. */
  archivedAtMs?: number;
}

/** A task: any note whose front-matter is marked `work: true`. */
export interface TaskRecord extends NoteRecord {
  work: NoteWorkFields;
}

interface NoteRow {
  note_id: string;
  scope: string;
  provider: string | null;
  agent_session_id: string | null;
  project_path: string | null;
  filename: string;
  rel_dir: string;
  rel_md_path: string;
  title: string | null;
  content_preview: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  fs_mtime_ms: number | null;
  gtd_status: string | null;
  next_action?: string | null;
  decision?: string | null;
  sessions_json?: string | null;
  projects_json?: string | null;
  primary_project?: string | null;
  work_note_id?: string | null;
  archived_at_ms?: number | null;
}

/** Work fields of a row that was joined against the `note_work` side table. */
function workFieldsFromRow(row: NoteRow): NoteWorkFields | undefined {
  if (!row.work_note_id) {
    return undefined;
  }
  const work: NoteWorkFields = {};
  if (row.next_action) work.next = row.next_action;
  if (row.decision) work.decision = row.decision;
  const sessions = parseStringListJson(row.sessions_json ?? null);
  if (sessions) work.sessions = sessions;
  const projects = parseStringListJson(row.projects_json ?? null);
  if (projects) work.projects = projects;
  if (row.primary_project) work.primaryProject = row.primary_project;
  return work;
}

/**
 * Every note read carries its task fields, so callers never have to ask
 * again whether a note is a task.
 */
const NOTE_COLUMNS = `n.*, g.status AS gtd_status, a.archived_at_ms AS archived_at_ms,
            w.note_id AS work_note_id, w.next_action, w.decision, w.sessions_json, w.projects_json, w.primary_project`;
const NOTE_JOINS = `LEFT JOIN note_gtd g ON g.note_id = n.note_id
     LEFT JOIN note_work w ON w.note_id = n.note_id
     LEFT JOIN note_archive a ON a.note_id = n.note_id`;

function mapRowWithWork(row: NoteRow): NoteRecord {
  return { ...mapRow(row), work: workFieldsFromRow(row) };
}

function mapRow(row: NoteRow): NoteRecord {
  return {
    noteId: row.note_id,
    scope: row.scope as NoteScope,
    provider: row.provider ?? undefined,
    agentSessionId: row.agent_session_id ?? undefined,
    projectPath: row.project_path ?? undefined,
    filename: row.filename,
    relDir: normalizeRelDir(row.rel_dir),
    relMdPath: row.rel_md_path,
    title: row.title ?? undefined,
    contentPreview: row.content_preview ?? undefined,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    fsMtimeMs: row.fs_mtime_ms ?? undefined,
    gtdStatus: row.gtd_status && isGtdStatus(row.gtd_status) ? row.gtd_status : undefined,
    archivedAtMs: row.archived_at_ms == null ? undefined : Number(row.archived_at_ms)
  };
}

function sqlNullOrString(value: string | undefined): string {
  if (value === undefined) {
    return "NULL";
  }
  return `'${escapeSqlLiteral(value)}'`;
}

export async function listAllNotes(dbPath: string, limit?: number): Promise<NoteRecord[]> {
  const limitClause = limit == null
    ? ""
    : ` LIMIT ${Math.max(1, Math.min(Math.floor(Number(limit)) || 1, 50_000))}`;
  const rows = await runSqliteJson<NoteRow>(
    dbPath,
    `SELECT ${NOTE_COLUMNS}
     FROM notes n
     ${NOTE_JOINS}
     ORDER BY n.updated_at_ms DESC${limitClause};`
  );
  return rows.map(mapRowWithWork);
}

export async function getNoteById(dbPath: string, noteId: string): Promise<NoteRecord | undefined> {
  const rows = await runSqliteJson<NoteRow>(
    dbPath,
    `SELECT ${NOTE_COLUMNS} FROM notes n ${NOTE_JOINS} WHERE n.note_id = '${escapeSqlLiteral(noteId)}' LIMIT 1;`
  );
  return rows[0] ? mapRowWithWork(rows[0]) : undefined;
}

export async function getNoteByRelPath(dbPath: string, relMdPath: string): Promise<NoteRecord | undefined> {
  const rows = await runSqliteJson<NoteRow>(
    dbPath,
    `SELECT ${NOTE_COLUMNS} FROM notes n ${NOTE_JOINS} WHERE n.rel_md_path = '${escapeSqlLiteral(relMdPath)}' LIMIT 1;`
  );
  return rows[0] ? mapRowWithWork(rows[0]) : undefined;
}

export async function listSessionNotes(
  dbPath: string,
  provider: AgentProvider,
  sessionId: string
): Promise<NoteRecord[]> {
  const rows = await runSqliteJson<NoteRow>(
    dbPath,
    `SELECT ${NOTE_COLUMNS} FROM notes n ${NOTE_JOINS}
     WHERE n.scope = 'session'
       AND provider = '${escapeSqlLiteral(provider)}'
       AND agent_session_id = '${escapeSqlLiteral(sessionId)}'
     ORDER BY updated_at_ms DESC;`
  );
  return rows.map(mapRowWithWork);
}

export async function listLibraryNotes(dbPath: string): Promise<NoteRecord[]> {
  const rows = await runSqliteJson<NoteRow>(
    dbPath,
    `SELECT ${NOTE_COLUMNS} FROM notes n ${NOTE_JOINS}
     WHERE n.scope = 'library'
     ORDER BY updated_at_ms DESC;`
  );
  return rows.map(mapRowWithWork);
}

export async function listProjectNotes(dbPath: string, projectPath: string): Promise<NoteRecord[]> {
  const normalized = normalizeProjectPath(projectPath);
  const rows = await runSqliteJson<NoteRow>(
    dbPath,
    `SELECT ${NOTE_COLUMNS} FROM notes n ${NOTE_JOINS}
     WHERE n.scope = 'project'
       AND project_path = '${escapeSqlLiteral(normalized)}'
     ORDER BY updated_at_ms DESC;`
  );
  return rows.map(mapRowWithWork);
}

/**
 * Build the notes-table upsert for a record whose path ownership and
 * createdAtMs are already resolved (see upsertNoteRecord). Statement form lets
 * batch callers (reconcile) commit many notes in one transaction.
 */
export function upsertNoteRecordStatement(
  record: NoteRecord,
  resolved: { noteId: string; createdAtMs: number }
): string {
  const projectPath =
    record.projectPath !== undefined ? normalizeProjectPath(record.projectPath) : undefined;
  return `INSERT INTO notes (
       note_id, scope, provider, agent_session_id, project_path,
       filename, rel_dir, rel_md_path, title, content_preview,
       created_at_ms, updated_at_ms, fs_mtime_ms
     ) VALUES (
       '${escapeSqlLiteral(resolved.noteId)}',
       '${escapeSqlLiteral(record.scope)}',
       ${sqlNullOrString(record.provider)},
       ${sqlNullOrString(record.agentSessionId)},
       ${sqlNullOrString(projectPath)},
       '${escapeSqlLiteral(record.filename)}',
       '${escapeSqlLiteral(normalizeRelDir(record.relDir))}',
       '${escapeSqlLiteral(record.relMdPath)}',
       ${sqlNullOrString(record.title)},
       ${sqlNullOrString(record.contentPreview)},
       ${resolved.createdAtMs},
       ${record.updatedAtMs},
       ${record.fsMtimeMs ?? "NULL"}
     )
     ON CONFLICT(note_id) DO UPDATE SET
       scope = excluded.scope,
       provider = excluded.provider,
       agent_session_id = excluded.agent_session_id,
       project_path = excluded.project_path,
       filename = excluded.filename,
       rel_dir = excluded.rel_dir,
       rel_md_path = excluded.rel_md_path,
       title = excluded.title,
       content_preview = excluded.content_preview,
       created_at_ms = excluded.created_at_ms,
       updated_at_ms = excluded.updated_at_ms,
       fs_mtime_ms = excluded.fs_mtime_ms`;
}

export async function upsertNoteRecord(dbPath: string, record: NoteRecord): Promise<void> {
  // Path is UNIQUE. If another note_id already owns this path, update that row
  // (path identity) instead of inserting a second note_id for the same file.
  const existingByPath = await getNoteByRelPath(dbPath, record.relMdPath);
  const noteId =
    existingByPath && existingByPath.noteId !== record.noteId
      ? existingByPath.noteId
      : record.noteId;
  const createdAtMs =
    existingByPath && existingByPath.noteId === noteId
      ? Math.min(existingByPath.createdAtMs, record.createdAtMs)
      : record.createdAtMs;

  await runSqlite(dbPath, `${upsertNoteRecordStatement(record, { noteId, createdAtMs })};`);
}

export function deleteNoteRecordStatements(noteId: string): string[] {
  const id = escapeSqlLiteral(noteId);
  return [
    `DELETE FROM note_gtd WHERE note_id = '${id}'`,
    `DELETE FROM note_work WHERE note_id = '${id}'`,
    `DELETE FROM note_archive WHERE note_id = '${id}'`,
    `DELETE FROM work_item_sessions WHERE work_item_note_id = '${id}'`,
    `DELETE FROM notes WHERE note_id = '${id}'`
  ];
}

export async function deleteNoteRecord(dbPath: string, noteId: string): Promise<void> {
  await runSqlite(dbPath, deleteNoteRecordStatements(noteId).join(";\n") + ";");
}

export async function deleteNotesByRelPaths(dbPath: string, relPaths: string[]): Promise<void> {
  if (!relPaths.length) {
    return;
  }
  const list = relPaths.map((p) => `'${escapeSqlLiteral(p)}'`).join(", ");
  await runSqlite(
    dbPath,
    `DELETE FROM note_gtd WHERE note_id IN (SELECT note_id FROM notes WHERE rel_md_path IN (${list}));
     DELETE FROM note_work WHERE note_id IN (SELECT note_id FROM notes WHERE rel_md_path IN (${list}));
     DELETE FROM note_archive WHERE note_id IN (SELECT note_id FROM notes WHERE rel_md_path IN (${list}));
     DELETE FROM work_item_sessions WHERE work_item_note_id IN (SELECT note_id FROM notes WHERE rel_md_path IN (${list}));
     DELETE FROM notes WHERE rel_md_path IN (${list});`
  );
}

/** Every task ↔ session link, with the task's display title. */
export interface TaskSessionLink {
  noteId: string;
  title?: string;
  provider: string;
  sessionId: string;
}

/** One linked session of a task, with the project its cwd belongs to. */
export interface TaskSessionDetail {
  provider: string;
  sessionId: string;
  projectPath?: string;
}

export async function listTaskSessionDetails(
  dbPath: string,
  noteId: string
): Promise<TaskSessionDetail[]> {
  const rows = await runSqliteJson<{ provider: string; agent_session_id: string; project_path: string | null }>(
    dbPath,
    `SELECT s.provider, s.agent_session_id, se.project_path
     FROM work_item_sessions s
     LEFT JOIN sessions se ON se.provider = s.provider AND se.agent_session_id = s.agent_session_id
     WHERE s.work_item_note_id = '${escapeSqlLiteral(noteId)}';`
  );
  return rows.map((row) => ({
    provider: row.provider,
    sessionId: row.agent_session_id,
    projectPath: row.project_path?.trim() || undefined
  }));
}

/** The task a session belongs to, when it is linked to one. */
export async function findTaskNoteIdForSession(
  dbPath: string,
  provider: string,
  sessionId: string
): Promise<string | undefined> {
  const rows = await runSqliteJson<{ work_item_note_id: string }>(
    dbPath,
    `SELECT work_item_note_id FROM work_item_sessions
     WHERE provider = '${escapeSqlLiteral(provider)}'
       AND agent_session_id = '${escapeSqlLiteral(sessionId)}'
     LIMIT 1;`
  );
  return rows[0]?.work_item_note_id?.trim() || undefined;
}

export async function listTaskSessionLinks(dbPath: string): Promise<TaskSessionLink[]> {
  const rows = await runSqliteJson<{ note_id: string; title: string | null; provider: string; agent_session_id: string }>(
    dbPath,
    `SELECT s.work_item_note_id AS note_id, n.title, s.provider, s.agent_session_id
     FROM work_item_sessions s
     LEFT JOIN notes n ON n.note_id = s.work_item_note_id;`
  );
  return rows.map((row) => ({
    noteId: row.note_id,
    title: row.title?.trim() || undefined,
    provider: row.provider,
    sessionId: row.agent_session_id
  }));
}

/** `note_id` → distinct project paths of the task's linked sessions. */
export async function listTaskSessionProjects(dbPath: string): Promise<Record<string, string[]>> {
  const rows = await runSqliteJson<{ note_id: string; project_path: string }>(
    dbPath,
    `SELECT DISTINCT s.work_item_note_id AS note_id, se.project_path AS project_path
     FROM work_item_sessions s
     JOIN sessions se ON se.provider = s.provider AND se.agent_session_id = s.agent_session_id
     WHERE se.project_path IS NOT NULL AND TRIM(se.project_path) != '';`
  );
  const output: Record<string, string[]> = {};
  for (const row of rows) {
    (output[row.note_id] ??= []).push(row.project_path);
  }
  return output;
}

export async function listTasks(dbPath: string): Promise<TaskRecord[]> {
  const rows = await runSqliteJson<NoteRow>(
    dbPath,
    `SELECT ${NOTE_COLUMNS}
     FROM notes n
     JOIN note_work w ON w.note_id = n.note_id
     LEFT JOIN note_gtd g ON g.note_id = n.note_id
     LEFT JOIN note_archive a ON a.note_id = n.note_id
     ORDER BY n.updated_at_ms DESC;`
  );
  return rows.map((row) => ({ ...mapRow(row), work: workFieldsFromRow(row) ?? {} }));
}

export async function loadSessionNoteFlags(dbPath: string): Promise<Set<string>> {
  const rows = await runSqliteJson<{ provider: string; agent_session_id: string }>(
    dbPath,
    `SELECT DISTINCT n.provider, n.agent_session_id
     FROM notes n
     LEFT JOIN note_archive a ON a.note_id = n.note_id
     WHERE n.scope = 'session'
       AND n.provider IS NOT NULL
       AND n.agent_session_id IS NOT NULL
       AND a.note_id IS NULL;`
  );
  const output = new Set<string>();
  for (const row of rows) {
    output.add(sessionGtdKey(row.provider, row.agent_session_id));
  }
  return output;
}

export async function loadProjectNoteFlags(dbPath: string): Promise<Set<string>> {
  const rows = await runSqliteJson<{ project_path: string }>(
    dbPath,
    `SELECT DISTINCT n.project_path
     FROM notes n
     LEFT JOIN note_archive a ON a.note_id = n.note_id
     WHERE n.scope = 'project'
       AND n.project_path IS NOT NULL
       AND a.note_id IS NULL;`
  );
  return new Set(rows.map((row) => normalizeProjectPath(row.project_path)));
}

interface NoteDirectoryRow {
  rel_dir: string;
  scope: string;
  owner_rel_dir: string;
  parent_rel_dir: string | null;
  name: string;
  provider: string | null;
  agent_session_id: string | null;
  project_path: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  archived_at_ms?: number | null;
}

function mapDirectoryRow(row: NoteDirectoryRow): NoteDirectoryRecord {
  return {
    relDir: normalizeRelDir(row.rel_dir),
    scope: row.scope as NoteScope,
    ownerRelDir: normalizeRelDir(row.owner_rel_dir),
    parentRelDir: row.parent_rel_dir ? normalizeRelDir(row.parent_rel_dir) : undefined,
    name: row.name,
    provider: row.provider ?? undefined,
    agentSessionId: row.agent_session_id ?? undefined,
    projectPath: row.project_path ?? undefined,
    createdAtMs: Number(row.created_at_ms),
    updatedAtMs: Number(row.updated_at_ms),
    archivedAtMs: row.archived_at_ms == null ? undefined : Number(row.archived_at_ms)
  };
}

export async function listAllNoteDirectories(dbPath: string): Promise<NoteDirectoryRecord[]> {
  const rows = await runSqliteJson<NoteDirectoryRow>(
    dbPath,
    `SELECT d.*, a.archived_at_ms AS archived_at_ms
     FROM note_directories d
     LEFT JOIN note_dir_archive a ON a.rel_dir = d.rel_dir
     ORDER BY d.updated_at_ms DESC, d.rel_dir ASC;`
  );
  return rows.map(mapDirectoryRow);
}

export async function getNoteDirectoryByRelDir(
  dbPath: string,
  relDir: string
): Promise<NoteDirectoryRecord | undefined> {
  const clean = normalizeRelDir(relDir);
  const rows = await runSqliteJson<NoteDirectoryRow>(
    dbPath,
    `SELECT d.*, a.archived_at_ms AS archived_at_ms
     FROM note_directories d
     LEFT JOIN note_dir_archive a ON a.rel_dir = d.rel_dir
     WHERE d.rel_dir = '${escapeSqlLiteral(clean)}'
     LIMIT 1;`
  );
  return rows[0] ? mapDirectoryRow(rows[0]) : undefined;
}

export function upsertNoteDirectoryRecordStatement(record: NoteDirectoryRecord): string {
  const relDir = normalizeRelDir(record.relDir);
  const ownerDir = normalizeRelDir(record.ownerRelDir);
  const parentDir = record.parentRelDir ? normalizeRelDir(record.parentRelDir) : undefined;
  const projectPath =
    record.projectPath !== undefined ? normalizeProjectPath(record.projectPath) : undefined;
  return `INSERT INTO note_directories (
       rel_dir, scope, owner_rel_dir, parent_rel_dir, name,
       provider, agent_session_id, project_path, created_at_ms, updated_at_ms
     ) VALUES (
       '${escapeSqlLiteral(relDir)}',
       '${escapeSqlLiteral(record.scope)}',
       '${escapeSqlLiteral(ownerDir)}',
       ${sqlNullOrString(parentDir)},
       '${escapeSqlLiteral(record.name)}',
       ${sqlNullOrString(record.provider)},
       ${sqlNullOrString(record.agentSessionId)},
       ${sqlNullOrString(projectPath)},
       ${record.createdAtMs},
       ${record.updatedAtMs}
     )
     ON CONFLICT(rel_dir) DO UPDATE SET
       scope = excluded.scope,
       owner_rel_dir = excluded.owner_rel_dir,
       parent_rel_dir = excluded.parent_rel_dir,
       name = excluded.name,
       provider = excluded.provider,
       agent_session_id = excluded.agent_session_id,
       project_path = excluded.project_path,
       updated_at_ms = excluded.updated_at_ms`;
}

export async function upsertNoteDirectoryRecord(
  dbPath: string,
  record: NoteDirectoryRecord
): Promise<void> {
  await runSqlite(dbPath, `${upsertNoteDirectoryRecordStatement(record)};`);
}

export function deleteNoteDirectoriesStatements(relDirs: readonly string[]): string[] {
  if (!relDirs.length) return [];
  const list = relDirs.map((d) => `'${escapeSqlLiteral(normalizeRelDir(d))}'`).join(", ");
  return [
    `DELETE FROM note_dir_archive WHERE rel_dir IN (${list})`,
    `DELETE FROM note_directories WHERE rel_dir IN (${list})`
  ];
}

export async function deleteNoteDirectoriesByRelDirs(
  dbPath: string,
  relDirs: readonly string[]
): Promise<void> {
  const statements = deleteNoteDirectoriesStatements(relDirs);
  if (!statements.length) return;
  await runSqlite(dbPath, statements.join(";\n") + ";");
}

export async function renameNoteDirectoryInCatalog(
  dbPath: string,
  oldRelDir: string,
  newRelDir: string,
  newName: string,
  nowMs: number = Date.now()
): Promise<void> {
  const oldClean = normalizeRelDir(oldRelDir);
  const newClean = normalizeRelDir(newRelDir);
  const oldLike = escapeSqlLiteral(
    `${oldClean}/`.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")
  );
  const oldEsc = escapeSqlLiteral(oldClean);

  const [dirRows, noteRows, archiveRows] = await Promise.all([
    runSqliteJson<NoteDirectoryRow>(
      dbPath,
      `SELECT * FROM note_directories
       WHERE rel_dir = '${oldEsc}' OR rel_dir LIKE '${oldLike}%' ESCAPE '\\';`
    ),
    runSqliteJson<{ note_id: string; filename: string; rel_dir: string }>(
      dbPath,
      `SELECT note_id, filename, rel_dir FROM notes
       WHERE rel_dir = '${oldEsc}' OR rel_dir LIKE '${oldLike}%' ESCAPE '\\';`
    ),
    runSqliteJson<{ rel_dir: string; archived_at_ms: number }>(
      dbPath,
      `SELECT rel_dir, archived_at_ms FROM note_dir_archive
       WHERE rel_dir = '${oldEsc}' OR rel_dir LIKE '${oldLike}%' ESCAPE '\\';`
    )
  ]);

  const statements: string[] = [];
  for (const row of dirRows) {
    const cur = normalizeRelDir(row.rel_dir);
    const suffix = cur === oldClean ? "" : cur.slice(oldClean.length);
    const updatedRelDir = `${newClean}${suffix}`;
    const updatedParent =
      cur === oldClean
        ? row.parent_rel_dir
        : row.parent_rel_dir
          ? `${newClean}${normalizeRelDir(row.parent_rel_dir).slice(oldClean.length)}`
          : null;
    const updatedName = cur === oldClean ? newName : row.name;
    statements.push(
      `UPDATE note_directories
       SET rel_dir = '${escapeSqlLiteral(updatedRelDir)}',
           parent_rel_dir = ${updatedParent ? `'${escapeSqlLiteral(updatedParent)}'` : "NULL"},
           name = '${escapeSqlLiteral(updatedName)}',
           updated_at_ms = ${nowMs}
       WHERE rel_dir = '${escapeSqlLiteral(row.rel_dir)}';`
    );
  }
  for (const row of noteRows) {
    const cur = normalizeRelDir(row.rel_dir);
    const suffix = cur === oldClean ? "" : cur.slice(oldClean.length);
    const updatedRelDir = `${newClean}${suffix}`;
    const updatedRelMdPath = noteRelMdPathInDir(updatedRelDir, row.filename);
    statements.push(
      `UPDATE notes
       SET rel_dir = '${escapeSqlLiteral(updatedRelDir)}',
           rel_md_path = '${escapeSqlLiteral(updatedRelMdPath)}',
           updated_at_ms = ${nowMs}
       WHERE note_id = '${escapeSqlLiteral(row.note_id)}';`
    );
  }
  for (const row of archiveRows) {
    const cur = normalizeRelDir(row.rel_dir);
    const suffix = cur === oldClean ? "" : cur.slice(oldClean.length);
    const updatedRelDir = `${newClean}${suffix}`;
    statements.push(
      `UPDATE note_dir_archive
       SET rel_dir = '${escapeSqlLiteral(updatedRelDir)}'
       WHERE rel_dir = '${escapeSqlLiteral(row.rel_dir)}';`
    );
  }
  if (statements.length > 0) {
    await runSqlite(dbPath, statements.join("\n"));
  }
}

export async function getCatalogMeta(dbPath: string, key: string): Promise<string | undefined> {
  try {
    const rows = await runSqliteJson<{ value: string }>(
      dbPath,
      `SELECT value FROM catalog_meta WHERE key = '${escapeSqlLiteral(key)}' LIMIT 1;`
    );
    return rows[0]?.value;
  } catch {
    return undefined;
  }
}

export async function setCatalogMeta(dbPath: string, key: string, value: string): Promise<void> {
  await runSqlite(
    dbPath,
    `INSERT INTO catalog_meta (key, value) VALUES ('${escapeSqlLiteral(key)}', '${escapeSqlLiteral(value)}')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value;`
  );
}

export async function listLegacySessionNotes(
  dbPath: string
): Promise<Array<{ provider: string; agent_session_id: string; content: string; updated_at_ms: number }>> {
  try {
    return await runSqliteJson(
      dbPath,
      `SELECT provider, agent_session_id, content, updated_at_ms FROM session_notes
       WHERE TRIM(content) != '';`
    );
  } catch {
    return [];
  }
}

export async function listLegacyProjectNotes(
  dbPath: string
): Promise<Array<{ project_path: string; content: string; updated_at_ms: number }>> {
  try {
    return await runSqliteJson(
      dbPath,
      `SELECT project_path, content, updated_at_ms FROM project_notes
       WHERE TRIM(content) != '';`
    );
  } catch {
    return [];
  }
}
