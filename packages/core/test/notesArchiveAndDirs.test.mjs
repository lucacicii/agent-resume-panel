import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  NotesStore,
  catalogDbPath,
  ensureExtensionCatalogSchema,
  listAllNoteDirectories,
  listAllNotes,
  ownerRelDir
} from "../dist/index.js";

async function withTempStore(run) {
  const panelHome = await fs.mkdtemp(path.join(os.tmpdir(), "agent-resume-notes-archive-"));
  const dbPath = catalogDbPath(panelHome);
  try {
    await ensureExtensionCatalogSchema(dbPath);
    const store = new NotesStore(dbPath, panelHome);
    await store.initialize();
    await run({ panelHome, dbPath, store });
  } finally {
    await fs.rm(panelHome, { recursive: true, force: true });
  }
}

test("NotesStore scans, creates, renames, and deletes nested custom subdirectories", async () => {
  await withTempStore(async ({ panelHome, dbPath, store }) => {
    const libDir = await store.createDirectory({ scope: "library" }, "Architecture");
    assert.equal(libDir.relDir, "library/Architecture");
    assert.equal(libDir.ownerRelDir, "library");
    assert.equal(libDir.parentRelDir, "library");

    const nestedDir = await store.createDirectory({ relDir: libDir.relDir }, "RFCs");
    assert.equal(nestedDir.relDir, "library/Architecture/RFCs");
    assert.equal(nestedDir.parentRelDir, "library/Architecture");

    const noteInNested = await store.createNoteInDir(nestedDir.relDir, "# RFC 001\n\nBody");
    assert.equal(noteInNested.relDir, "library/Architecture/RFCs");
    assert.equal(noteInNested.scope, "library");

    // Empty subdirectory created externally on disk is also discovered by reload/reconcile.
    const externalDir = path.join(panelHome, "notes", "library", "ExternalEmpty");
    await fs.mkdir(externalDir, { recursive: true });
    // .assets directory must be ignored as a note directory.
    await fs.mkdir(path.join(panelHome, "notes", "library", "Architecture", "ignored.assets"), {
      recursive: true
    });
    await store.reload();

    const dirs = store.getAllDirectories();
    assert.ok(dirs.some((d) => d.relDir === "library/ExternalEmpty"));
    assert.equal(dirs.some((d) => d.relDir.endsWith(".assets")), false);

    // Rename parent subdirectory updates descendant relDir and note relMdPath.
    const renamed = await store.renameDirectory("library/Architecture", "Specs");
    assert.equal(renamed.relDir, "library/Specs");
    assert.equal(renamed.name, "Specs");

    const updatedNotes = await listAllNotes(dbPath);
    const movedNote = updatedNotes.find((n) => n.noteId === noteInNested.noteId);
    assert.equal(movedNote?.relDir, "library/Specs/RFCs");
    assert.equal(
      movedNote?.relMdPath,
      path.join("notes", "library", "Specs", "RFCs", noteInNested.filename)
    );

    const updatedDirs = await listAllNoteDirectories(dbPath);
    assert.ok(updatedDirs.some((d) => d.relDir === "library/Specs/RFCs"));
    assert.equal(updatedDirs.some((d) => d.relDir === "library/Architecture"), false);

    // Deleting custom subdirectory removes notes & dirs on disk and in DB.
    await store.deleteDirectory("library/Specs");
    assert.equal((await listAllNotes(dbPath)).length, 0);
    assert.equal((await listAllNoteDirectories(dbPath)).some((d) => d.relDir.startsWith("library/Specs")), false);
  });
});

test("archiving notes and directories cascades, hides flags, and auto-unarchives on new notes", async () => {
  await withTempStore(async ({ dbPath, store }) => {
    const projectPath = "/tmp/demo-project";
    const session = { provider: "codex", id: "sess-1", projectPath };

    const sessNote1 = await store.createSessionNote(session, "# Session Note 1");
    assert.equal(store.hasSessionNote(session), true);

    // Archive single session note -> session badge clears, note keeps archivedAtMs.
    await store.archiveNotes([sessNote1.noteId]);
    assert.equal(store.hasSessionNote(session), false);
    assert.ok((await store.getNote(sessNote1.noteId))?.archivedAtMs);

    // Unarchive single note -> session badge returns.
    await store.unarchiveNotes([sessNote1.noteId]);
    assert.equal(store.hasSessionNote(session), true);
    assert.equal((await store.getNote(sessNote1.noteId))?.archivedAtMs, undefined);

    // Project owner directory with nested subdir + notes.
    const projRootRelDir = ownerRelDir({ scope: "project", projectPath });
    const projNote1 = await store.createProjectNote(projectPath, "# Project Note 1");
    const subDir = await store.createDirectory({ scope: "project", projectPath }, "Specs");
    const subNote = await store.createNoteInDir(subDir.relDir, "# Sub Note");
    assert.equal(store.hasProjectNote(projectPath), true);

    // Archive project directory -> project dir, subdir, and both notes become archived; project flag clears.
    await store.archiveDirectory(projRootRelDir);
    assert.equal(store.hasProjectNote(projectPath), false);
    const dirsAfterArchive = store.getAllDirectories();
    assert.ok(dirsAfterArchive.find((d) => d.relDir === projRootRelDir)?.archivedAtMs);
    assert.ok(dirsAfterArchive.find((d) => d.relDir === subDir.relDir)?.archivedAtMs);
    assert.ok((await store.getNote(projNote1.noteId))?.archivedAtMs);
    assert.ok((await store.getNote(subNote.noteId))?.archivedAtMs);

    // Creating a new note in the archived project auto-unarchives the project directory,
    // while keeping old archived notes & archived sibling subdir archived.
    const projNote2 = await store.createProjectNote(projectPath, "# Fresh Project Note");
    assert.equal(store.hasProjectNote(projectPath), true);
    assert.equal(projNote2.archivedAtMs, undefined);

    const dirsAfterNewNote = store.getAllDirectories();
    assert.equal(dirsAfterNewNote.find((d) => d.relDir === projRootRelDir)?.archivedAtMs, undefined);
    assert.ok(dirsAfterNewNote.find((d) => d.relDir === subDir.relDir)?.archivedAtMs);
    assert.ok((await store.getNote(projNote1.noteId))?.archivedAtMs);
    assert.ok((await store.getNote(subNote.noteId))?.archivedAtMs);

    // Re-archive project, then unarchive single subNote -> unarchives ancestor chain (subDir + projRootRelDir),
    // while leaving sibling projNote1 archived.
    await store.archiveDirectory(projRootRelDir);
    await store.unarchiveNotes([subNote.noteId]);
    const dirsAfterSingleUnarchive = store.getAllDirectories();
    assert.equal(dirsAfterSingleUnarchive.find((d) => d.relDir === projRootRelDir)?.archivedAtMs, undefined);
    assert.equal(dirsAfterSingleUnarchive.find((d) => d.relDir === subDir.relDir)?.archivedAtMs, undefined);
    assert.equal((await store.getNote(subNote.noteId))?.archivedAtMs, undefined);
    assert.ok((await store.getNote(projNote1.noteId))?.archivedAtMs);

    // Unarchive whole project directory -> restores remaining archived notes inside it.
    await store.unarchiveDirectory(projRootRelDir);
    assert.equal((await store.getNote(projNote1.noteId))?.archivedAtMs, undefined);
    assert.equal((await listAllNotes(dbPath)).filter((n) => n.archivedAtMs !== undefined).length, 0);
  });
});

test("dot-prefixed project paths (e.g. ~/.agent-resume-panel) work across reload and archiving", async () => {
  await withTempStore(async ({ store }) => {
    const dotProject = "/tmp/.agent-resume-panel";
    const created = await store.createProjectNote(dotProject, "# Dot Project Note");
    assert.ok(created.relDir.startsWith("projects/.agent-resume-panel__"));

    const sub = await store.createDirectory({ scope: "project", projectPath: dotProject }, "Docs");
    assert.equal(sub.relDir, `${created.relDir}/Docs`);

    await store.reload();
    assert.ok(store.getAllNotes().some((n) => n.noteId === created.noteId));
    assert.ok(store.getAllDirectories().some((d) => d.relDir === sub.relDir));

    await store.archiveDirectory(created.relDir);
    assert.equal(store.hasProjectNote(dotProject), false);
    await store.unarchiveDirectory(created.relDir);
    assert.equal(store.hasProjectNote(dotProject), true);
  });
});
