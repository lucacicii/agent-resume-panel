import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentProvider } from "../catalog/types";
import { normalizeProjectPath } from "../pathUtils";
import {
  deleteNoteDirectoriesByRelDirs,
  deleteNoteRecord,
  getCatalogMeta,
  listAllNoteDirectories,
  listAllNotes,
  listLegacyProjectNotes,
  listLegacySessionNotes,
  listProjectNotes,
  listSessionNotes,
  setCatalogMeta,
  upsertNoteDirectoryRecord,
  upsertNoteRecord,
  type NoteDirectoryRecord,
  type NoteRecord
} from "./catalogNotes";
import { contentPreview, extractTitle, noteTitle, parseNoteDocument } from "./frontmatter";
import { syncNoteWorkFromFrontmatter } from "./work";
import { formatNoteFilename, localDateString } from "./naming";
import { fileMtimeMs, newNoteId, pathExists, writeNewNoteFile } from "./fs";
import {
  NoteOwner,
  isArchivableRelDir,
  normalizeRelDir,
  noteAbsMdPath,
  noteRelMdPathInDir,
  notesRoot,
  ownerRelDir,
  parentRelDir,
  parseOwnerJson
} from "./paths";

const LEGACY_MIGRATION_KEY = "notes_disk_migrated_v1";

export async function migrateLegacyNotesToDisk(dbPath: string, panelHome: string): Promise<void> {
  const flag = await getCatalogMeta(dbPath, LEGACY_MIGRATION_KEY);
  if (flag === "1") {
    return;
  }

  const legacySessions = await listLegacySessionNotes(dbPath);
  const legacyProjects = await listLegacyProjectNotes(dbPath);

  for (const row of legacySessions) {
    const owner: NoteOwner = {
      scope: "session",
      provider: row.provider as AgentProvider,
      sessionId: row.agent_session_id
    };
    // Idempotent: skip when this session already has indexed notes (partial re-run).
    const existing = await listSessionNotes(
      dbPath,
      row.provider as AgentProvider,
      row.agent_session_id
    );
    if (existing.length > 0) {
      continue;
    }
    const date = new Date(row.updated_at_ms || Date.now());
    const filename = formatNoteFilename(localDateString(date), 1);
    const absPath = noteAbsMdPath(panelHome, owner, filename);
    // If the target file already exists (previous run wrote disk but not DB), let reconcile index it.
    if (await pathExists(absPath)) {
      continue;
    }
    const noteId = newNoteId();
    const { absPath: writtenPath } = await writeNewNoteFile({
      panelHome,
      owner,
      filename,
      noteId,
      body: row.content,
      createdAtMs: row.updated_at_ms || Date.now()
    });
    const mtime = await fileMtimeMs(writtenPath);
    await upsertNoteRecord(dbPath, {
      noteId,
      scope: "session",
      provider: row.provider,
      agentSessionId: row.agent_session_id,
      filename,
      relDir: ownerRelDir(owner),
      relMdPath: path.join("notes", ownerRelDir(owner), filename),
      title: extractTitle(row.content),
      contentPreview: contentPreview(row.content),
      createdAtMs: row.updated_at_ms || Date.now(),
      updatedAtMs: row.updated_at_ms || Date.now(),
      fsMtimeMs: mtime
    });
  }

  for (const row of legacyProjects) {
    const owner: NoteOwner = {
      scope: "project",
      projectPath: normalizeProjectPath(row.project_path)
    };
    const existing = await listProjectNotes(dbPath, owner.projectPath);
    if (existing.length > 0) {
      continue;
    }
    const date = new Date(row.updated_at_ms || Date.now());
    const filename = formatNoteFilename(localDateString(date), 1);
    const absPath = noteAbsMdPath(panelHome, owner, filename);
    if (await pathExists(absPath)) {
      continue;
    }
    const noteId = newNoteId();
    const { absPath: writtenPath } = await writeNewNoteFile({
      panelHome,
      owner,
      filename,
      noteId,
      body: row.content,
      createdAtMs: row.updated_at_ms || Date.now()
    });
    const mtime = await fileMtimeMs(writtenPath);
    await upsertNoteRecord(dbPath, {
      noteId,
      scope: "project",
      projectPath: owner.projectPath,
      filename,
      relDir: ownerRelDir(owner),
      relMdPath: path.join("notes", ownerRelDir(owner), filename),
      title: extractTitle(row.content),
      contentPreview: contentPreview(row.content),
      createdAtMs: row.updated_at_ms || Date.now(),
      updatedAtMs: row.updated_at_ms || Date.now(),
      fsMtimeMs: mtime
    });
  }

  await setCatalogMeta(dbPath, LEGACY_MIGRATION_KEY, "1");
}

export async function reconcileNotesIndex(dbPath: string, panelHome: string): Promise<void> {
  await migrateLegacyNotesToDisk(dbPath, panelHome);

  const root = notesRoot(panelHome);
  await fs.mkdir(root, { recursive: true });

  const { notes: onDisk, directories: onDiskDirs } = await scanNotesTree(panelHome);
  const [existing, existingDirs] = await Promise.all([
    listAllNotes(dbPath),
    listAllNoteDirectories(dbPath)
  ]);
  const byRel = new Map(existing.map((n) => [n.relMdPath, n]));
  const seen = new Set<string>();

  for (const entry of onDisk) {
    seen.add(entry.relMdPath);
    const prev = byRel.get(entry.relMdPath);
    if (prev && prev.fsMtimeMs === entry.mtimeMs && prev.relDir === entry.relDir && prev.noteId) {
      continue;
    }
    const raw = await fs.readFile(entry.absPath, "utf8");
    const doc = parseNoteDocument(raw);
    // Path is the stable index identity; prefer the existing DB row for this path.
    const noteId = prev?.noteId || doc.frontmatter.id || newNoteId();
    const owner = entry.owner;
    const record: NoteRecord = {
      noteId,
      scope: owner.scope,
      provider: owner.scope === "session" ? owner.provider : undefined,
      agentSessionId: owner.scope === "session" ? owner.sessionId : undefined,
      projectPath:
        owner.scope === "project"
          ? owner.projectPath
          : owner.scope === "session"
            ? owner.projectPath ?? doc.frontmatter.projectPath
            : undefined,
      filename: entry.filename,
      relDir: entry.relDir,
      relMdPath: entry.relMdPath,
      title: noteTitle(doc.frontmatter, doc.body),
      contentPreview: contentPreview(doc.body),
      createdAtMs: prev?.createdAtMs ?? entry.mtimeMs,
      updatedAtMs: entry.mtimeMs,
      fsMtimeMs: entry.mtimeMs
    };
    await upsertNoteRecord(dbPath, record);
    await syncNoteWorkFromFrontmatter(dbPath, noteId, doc.frontmatter);
  }

  for (const note of existing) {
    if (!seen.has(note.relMdPath)) {
      await deleteNoteRecord(dbPath, note.noteId);
    }
  }

  const existingDirsByRel = new Map(existingDirs.map((d) => [d.relDir, d]));
  const seenDirs = new Set<string>();
  for (const dir of onDiskDirs) {
    seenDirs.add(dir.relDir);
    const prev = existingDirsByRel.get(dir.relDir);
    if (
      prev &&
      prev.name === dir.name &&
      prev.parentRelDir === dir.parentRelDir &&
      prev.projectPath === dir.projectPath &&
      prev.updatedAtMs === dir.updatedAtMs
    ) {
      continue;
    }
    await upsertNoteDirectoryRecord(dbPath, {
      ...dir,
      createdAtMs: prev?.createdAtMs ?? dir.createdAtMs
    });
  }

  const removedDirs = existingDirs
    .map((d) => d.relDir)
    .filter((relDir) => !seenDirs.has(relDir));
  if (removedDirs.length > 0) {
    await deleteNoteDirectoriesByRelDirs(dbPath, removedDirs);
  }
}

interface ScannedNote {
  absPath: string;
  relDir: string;
  relMdPath: string;
  filename: string;
  mtimeMs: number;
  owner: NoteOwner;
}

type ScannedDirectory = Omit<NoteDirectoryRecord, "archivedAtMs">;

async function scanNotesTree(
  panelHome: string
): Promise<{ notes: ScannedNote[]; directories: ScannedDirectory[] }> {
  const root = notesRoot(panelHome);
  const notes: ScannedNote[] = [];
  const directories: ScannedDirectory[] = [];

  const libraryRoot = path.join(root, "library");
  try {
    const owner: NoteOwner = { scope: "library" };
    await collectSubtree(libraryRoot, owner, [], notes, directories);
  } catch {
    // no library yet
  }

  const projectsRoot = path.join(root, "projects");
  try {
    const projectDirs = await fs.readdir(projectsRoot, { withFileTypes: true });
    for (const dirent of projectDirs) {
      if (!dirent.isDirectory()) {
        continue;
      }
      const ownerDir = path.join(projectsRoot, dirent.name);
      const owner = await readOwnerOrInfer(ownerDir, { kind: "project", dirName: dirent.name });
      if (!owner || owner.scope !== "project") {
        continue;
      }
      await collectSubtree(ownerDir, owner, [], notes, directories);
    }
  } catch {
    // no projects yet
  }

  const sessionsRoot = path.join(root, "sessions");
  try {
    const providers = await fs.readdir(sessionsRoot, { withFileTypes: true });
    for (const providerEnt of providers) {
      if (!providerEnt.isDirectory() || providerEnt.name.startsWith(".")) {
        continue;
      }
      const providerDir = path.join(sessionsRoot, providerEnt.name);
      const sessionDirs = await fs.readdir(providerDir, { withFileTypes: true });
      for (const sessionEnt of sessionDirs) {
        if (!sessionEnt.isDirectory() || sessionEnt.name.startsWith(".")) {
          continue;
        }
        const ownerDir = path.join(providerDir, sessionEnt.name);
        const owner = await readOwnerOrInfer(ownerDir, {
          kind: "session",
          provider: providerEnt.name,
          dirName: sessionEnt.name
        });
        if (!owner || owner.scope !== "session") {
          continue;
        }
        await collectSubtree(ownerDir, owner, [], notes, directories);
      }
    }
  } catch {
    // no sessions yet
  }

  return { notes, directories };
}

async function collectSubtree(
  dirPath: string,
  owner: NoteOwner,
  subSegments: string[],
  notes: ScannedNote[],
  directories: ScannedDirectory[]
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return;
  }

  const ownerRootRel = normalizeRelDir(ownerRelDir(owner));
  const relDir =
    subSegments.length > 0
      ? normalizeRelDir(`${ownerRootRel}/${subSegments.join("/")}`)
      : ownerRootRel;

  if (isArchivableRelDir(relDir)) {
    const dirMtime = await fileMtimeMs(dirPath).catch(() => Date.now());
    const name =
      subSegments.length > 0
        ? subSegments[subSegments.length - 1]
        : owner.scope === "project"
          ? path.basename(owner.projectPath) || owner.projectPath
          : owner.scope === "session"
            ? owner.sessionId
            : "library";
    directories.push({
      relDir,
      scope: owner.scope,
      ownerRelDir: ownerRootRel,
      parentRelDir: parentRelDir(relDir),
      name,
      provider: owner.scope === "session" ? owner.provider : undefined,
      agentSessionId: owner.scope === "session" ? owner.sessionId : undefined,
      projectPath:
        owner.scope === "project" || owner.scope === "session" ? owner.projectPath : undefined,
      createdAtMs: dirMtime,
      updatedAtMs: dirMtime
    });
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    if (entry.isDirectory()) {
      if (entry.name.toLowerCase().endsWith(".assets")) {
        continue;
      }
      await collectSubtree(
        path.join(dirPath, entry.name),
        owner,
        [...subSegments, entry.name],
        notes,
        directories
      );
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith(".md")) {
      continue;
    }
    const absPath = path.join(dirPath, entry.name);
    const relMdPath = noteRelMdPathInDir(relDir, entry.name);
    const mtimeMs = await fileMtimeMs(absPath);
    notes.push({
      absPath,
      relDir,
      relMdPath,
      filename: entry.name,
      mtimeMs,
      owner
    });
  }
}

async function readOwnerOrInfer(
  ownerDir: string,
  hint:
    | { kind: "project"; dirName: string }
    | { kind: "session"; provider: string; dirName: string }
): Promise<NoteOwner | undefined> {
  try {
    const raw = await fs.readFile(path.join(ownerDir, ".owner.json"), "utf8");
    const parsed = parseOwnerJson(JSON.parse(raw));
    if (parsed) {
      return parsed;
    }
  } catch {
    // fall through
  }

  if (hint.kind === "project") {
    return undefined;
  }

  try {
    const sessionId = Buffer.from(hint.dirName, "base64url").toString("utf8");
    if (!sessionId) {
      return undefined;
    }
    return {
      scope: "session",
      provider: hint.provider as AgentProvider,
      sessionId
    };
  } catch {
    return undefined;
  }
}