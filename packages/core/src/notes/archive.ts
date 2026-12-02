import { escapeSqlLiteral, runSqlite, runSqliteJson } from "../sqlite";
import {
  ancestorArchivableRelDirs,
  isArchivableRelDir,
  normalizeRelDir
} from "./paths";

interface NoteArchiveRow {
  note_id: string;
  archived_at_ms: number;
}

interface NoteDirArchiveRow {
  rel_dir: string;
  archived_at_ms: number;
}

function escapeSqlLikePrefix(prefix: string): string {
  return prefix
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "\\%")
    .replaceAll("_", "\\_");
}

function dirSubtreeSqlCondition(column: string, relDir: string): string {
  const clean = normalizeRelDir(relDir);
  const escExact = escapeSqlLiteral(clean);
  const escLike = escapeSqlLiteral(escapeSqlLikePrefix(`${clean}/`));
  return `(${column} = '${escExact}' OR ${column} LIKE '${escLike}%' ESCAPE '\\')`;
}

/** `note_id` → archive timestamp (ms) for every archived note. */
export async function loadNoteArchiveMap(dbPath: string): Promise<Record<string, number>> {
  const rows = await runSqliteJson<NoteArchiveRow>(
    dbPath,
    "SELECT note_id, archived_at_ms FROM note_archive;"
  );
  const output: Record<string, number> = {};
  for (const row of rows) {
    output[row.note_id] = Number(row.archived_at_ms);
  }
  return output;
}

export async function getNoteArchivedAtMs(
  dbPath: string,
  noteId: string
): Promise<number | undefined> {
  const rows = await runSqliteJson<Pick<NoteArchiveRow, "archived_at_ms">>(
    dbPath,
    `SELECT archived_at_ms FROM note_archive
     WHERE note_id = '${escapeSqlLiteral(noteId)}'
     LIMIT 1;`
  );
  const value = rows[0]?.archived_at_ms;
  return value === undefined ? undefined : Number(value);
}

/** Deduplicate and drop blanks so an empty batch is a no-op. */
function cleanNoteIds(noteIds: readonly string[]): string[] {
  return [...new Set(noteIds.map((id) => id.trim()).filter(Boolean))];
}

/** Mark notes archived. Re-archiving only refreshes the timestamp. */
export async function archiveNotes(dbPath: string, noteIds: readonly string[]): Promise<void> {
  const ids = cleanNoteIds(noteIds);
  if (ids.length === 0) return;
  const nowMs = Date.now();
  const values = ids
    .map((noteId) => `('${escapeSqlLiteral(noteId)}', ${nowMs})`)
    .join(", ");
  await runSqlite(
    dbPath,
    `INSERT INTO note_archive (note_id, archived_at_ms)
     VALUES ${values}
     ON CONFLICT(note_id) DO UPDATE SET archived_at_ms = excluded.archived_at_ms;`
  );
}

/** Restore notes from the archive. Ids that are not archived are ignored. */
export async function unarchiveNotes(dbPath: string, noteIds: readonly string[]): Promise<void> {
  const ids = cleanNoteIds(noteIds);
  if (ids.length === 0) return;
  const list = ids.map((noteId) => `'${escapeSqlLiteral(noteId)}'`).join(", ");
  await runSqlite(dbPath, `DELETE FROM note_archive WHERE note_id IN (${list});`);
}

/** `rel_dir` → archive timestamp (ms) for every archived note directory. */
export async function loadNoteDirArchiveMap(dbPath: string): Promise<Record<string, number>> {
  const rows = await runSqliteJson<NoteDirArchiveRow>(
    dbPath,
    "SELECT rel_dir, archived_at_ms FROM note_dir_archive;"
  );
  const output: Record<string, number> = {};
  for (const row of rows) {
    output[normalizeRelDir(row.rel_dir)] = Number(row.archived_at_ms);
  }
  return output;
}

export async function getNoteDirArchivedAtMs(
  dbPath: string,
  relDir: string
): Promise<number | undefined> {
  const clean = normalizeRelDir(relDir);
  const rows = await runSqliteJson<Pick<NoteDirArchiveRow, "archived_at_ms">>(
    dbPath,
    `SELECT archived_at_ms FROM note_dir_archive
     WHERE rel_dir = '${escapeSqlLiteral(clean)}'
     LIMIT 1;`
  );
  const value = rows[0]?.archived_at_ms;
  return value === undefined ? undefined : Number(value);
}

function cleanRelDirs(relDirs: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of relDirs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const clean = normalizeRelDir(trimmed);
    if (!isArchivableRelDir(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Archive directories along with their nested subdirectories and existing notes.
 * Notes already archived keep their original archive timestamp.
 */
export async function archiveNoteDirectories(
  dbPath: string,
  relDirs: readonly string[]
): Promise<{ archivedDirs: string[]; archivedNoteIds: string[] }> {
  const dirs = cleanRelDirs(relDirs);
  if (dirs.length === 0) {
    return { archivedDirs: [], archivedNoteIds: [] };
  }
  const nowMs = Date.now();
  const dirWhere = dirs.map((d) => dirSubtreeSqlCondition("rel_dir", d)).join(" OR ");

  const subDirRows = await runSqliteJson<{ rel_dir: string }>(
    dbPath,
    `SELECT rel_dir FROM note_directories WHERE ${dirWhere};`
  );
  const allDirs = [...new Set([...dirs, ...subDirRows.map((r) => normalizeRelDir(r.rel_dir))])];

  const noteRows = await runSqliteJson<{ note_id: string }>(
    dbPath,
    `SELECT note_id FROM notes WHERE ${dirWhere};`
  );
  const noteIds = noteRows.map((r) => r.note_id).filter(Boolean);

  const statements: string[] = [];
  if (allDirs.length > 0) {
    const dirValues = allDirs
      .map((dir) => `('${escapeSqlLiteral(dir)}', ${nowMs})`)
      .join(", ");
    statements.push(
      `INSERT INTO note_dir_archive (rel_dir, archived_at_ms)
       VALUES ${dirValues}
       ON CONFLICT(rel_dir) DO UPDATE SET archived_at_ms = excluded.archived_at_ms;`
    );
  }
  if (noteIds.length > 0) {
    const noteValues = noteIds
      .map((id) => `('${escapeSqlLiteral(id)}', ${nowMs})`)
      .join(", ");
    statements.push(
      `INSERT INTO note_archive (note_id, archived_at_ms)
       VALUES ${noteValues}
       ON CONFLICT(note_id) DO NOTHING;`
    );
  }
  if (statements.length > 0) {
    await runSqlite(dbPath, statements.join("\n"));
  }
  return { archivedDirs: allDirs, archivedNoteIds: noteIds };
}

/**
 * Restore archived directories (plus any archived ancestors and nested subdirectories)
 * and unarchive notes inside those directories.
 */
export async function unarchiveNoteDirectories(
  dbPath: string,
  relDirs: readonly string[]
): Promise<{ unarchivedDirs: string[]; unarchivedNoteIds: string[] }> {
  const dirs = cleanRelDirs(relDirs);
  if (dirs.length === 0) {
    return { unarchivedDirs: [], unarchivedNoteIds: [] };
  }
  const ancestors = new Set<string>();
  for (const dir of dirs) {
    for (const anc of ancestorArchivableRelDirs(dir)) {
      ancestors.add(anc);
    }
  }
  const subtreeWhere = dirs.map((d) => dirSubtreeSqlCondition("rel_dir", d)).join(" OR ");
  const ancestorList = [...ancestors].map((d) => `'${escapeSqlLiteral(d)}'`).join(", ");

  const [archivedDirsRows, archivedNotesRows] = await Promise.all([
    runSqliteJson<{ rel_dir: string }>(
      dbPath,
      `SELECT rel_dir FROM note_dir_archive
       WHERE (${subtreeWhere})${ancestorList ? ` OR rel_dir IN (${ancestorList})` : ""};`
    ),
    runSqliteJson<{ note_id: string }>(
      dbPath,
      `SELECT n.note_id FROM notes n
       JOIN note_archive a ON a.note_id = n.note_id
       WHERE ${dirs.map((d) => dirSubtreeSqlCondition("n.rel_dir", d)).join(" OR ")};`
    )
  ]);

  const statements: string[] = [
    `DELETE FROM note_dir_archive WHERE (${subtreeWhere})${ancestorList ? ` OR rel_dir IN (${ancestorList})` : ""};`,
    `DELETE FROM note_archive WHERE note_id IN (SELECT note_id FROM notes WHERE ${subtreeWhere});`
  ];
  await runSqlite(dbPath, statements.join("\n"));

  return {
    unarchivedDirs: archivedDirsRows.map((r) => normalizeRelDir(r.rel_dir)),
    unarchivedNoteIds: archivedNotesRows.map((r) => r.note_id)
  };
}

/**
 * Restore notes from the archive and unarchive any archived ancestor directories
 * while keeping sibling archived notes and subdirectories archived.
 */
export async function unarchiveNotesWithAncestors(
  dbPath: string,
  noteIds: readonly string[]
): Promise<{ unarchivedNoteIds: string[]; unarchivedDirs: string[] }> {
  const ids = cleanNoteIds(noteIds);
  if (ids.length === 0) {
    return { unarchivedNoteIds: [], unarchivedDirs: [] };
  }
  const list = ids.map((noteId) => `'${escapeSqlLiteral(noteId)}'`).join(", ");
  const rows = await runSqliteJson<{ note_id: string; rel_dir: string }>(
    dbPath,
    `SELECT note_id, rel_dir FROM notes WHERE note_id IN (${list});`
  );
  const ancestors = new Set<string>();
  for (const row of rows) {
    if (!row.rel_dir) continue;
    for (const anc of ancestorArchivableRelDirs(row.rel_dir)) {
      ancestors.add(anc);
    }
  }

  let unarchivedDirs: string[] = [];
  if (ancestors.size > 0) {
    const ancList = [...ancestors].map((d) => `'${escapeSqlLiteral(d)}'`).join(", ");
    const existingAnc = await runSqliteJson<{ rel_dir: string }>(
      dbPath,
      `SELECT rel_dir FROM note_dir_archive WHERE rel_dir IN (${ancList});`
    );
    unarchivedDirs = existingAnc.map((r) => normalizeRelDir(r.rel_dir));
    if (unarchivedDirs.length > 0) {
      await runSqlite(dbPath, `DELETE FROM note_dir_archive WHERE rel_dir IN (${ancList});`);
    }
  }

  await unarchiveNotes(dbPath, ids);
  return { unarchivedNoteIds: ids, unarchivedDirs };
}

/**
 * Auto-unarchive ancestor directories when a new note or subdirectory is placed inside `relDir`.
 * Existing archived notes and sibling subdirectories remain archived.
 */
export async function unarchiveAncestorNoteDirsIfArchived(
  dbPath: string,
  relDir: string
): Promise<string[]> {
  const ancestors = ancestorArchivableRelDirs(relDir);
  if (ancestors.length === 0) {
    return [];
  }
  const list = ancestors.map((d) => `'${escapeSqlLiteral(d)}'`).join(", ");
  const rows = await runSqliteJson<{ rel_dir: string }>(
    dbPath,
    `SELECT rel_dir FROM note_dir_archive WHERE rel_dir IN (${list});`
  );
  if (rows.length === 0) {
    return [];
  }
  await runSqlite(dbPath, `DELETE FROM note_dir_archive WHERE rel_dir IN (${list});`);
  return rows.map((r) => normalizeRelDir(r.rel_dir));
}
