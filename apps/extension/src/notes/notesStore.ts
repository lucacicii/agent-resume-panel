import * as path from "node:path";
import * as vscode from "vscode";
import {
  NotesStore as CoreNotesStore,
  absDirFromRelDir,
  type ImportNotesResult,
  type NoteDirectoryRecord,
  type NoteRecord
} from "@agent-resume/core/extension";

export type { ImportNotesResult, NoteDirectoryRecord, NoteRecord };

export class NotesStore extends CoreNotesStore {
  constructor(
    dbPath: string,
    panelHome?: string,
    ensureSchema?: (dbPath: string) => Promise<void>
  ) {
    super(dbPath, panelHome, ensureSchema);
  }

  async renameNote(noteId: string, desiredName: string): Promise<NoteRecord> {
    const record = await this.getNote(noteId);
    const oldAbs = record ? this.absolutePath(record) : "";
    const updated = await super.renameNote(noteId, desiredName);
    if (oldAbs) {
      await rebindNoteEditors(oldAbs, this.absolutePath(updated));
    }
    return updated;
  }

  async moveNote(
    noteId: string,
    owner: Parameters<CoreNotesStore["moveNote"]>[1]
  ): Promise<NoteRecord> {
    const record = await this.getNote(noteId);
    const oldAbs = record ? this.absolutePath(record) : "";
    const updated = await super.moveNote(noteId, owner);
    if (oldAbs) {
      await rebindNoteEditors(oldAbs, this.absolutePath(updated));
    }
    return updated;
  }

  async renameDirectory(relDir: string, newName: string): Promise<NoteDirectoryRecord> {
    const oldDirAbs = absDirFromRelDir(this.getPanelHome(), relDir);
    const updated = await super.renameDirectory(relDir, newName);
    const newDirAbs = absDirFromRelDir(this.getPanelHome(), updated.relDir);
    await rebindNoteEditorsInDirectory(oldDirAbs, newDirAbs);
    return updated;
  }
}

async function rebindNoteEditorsInDirectory(oldDirAbs: string, newDirAbs: string): Promise<void> {
  const prefix = oldDirAbs.endsWith(path.sep) ? oldDirAbs : `${oldDirAbs}${path.sep}`;
  const matching = vscode.workspace.textDocuments
    .filter((doc) => doc.uri.scheme === "file" && doc.uri.fsPath.startsWith(prefix))
    .map((doc) => doc.uri.fsPath);
  for (const oldAbs of [...new Set(matching)]) {
    const rel = path.relative(oldDirAbs, oldAbs);
    await rebindNoteEditors(oldAbs, path.join(newDirAbs, rel));
  }
}

async function rebindNoteEditors(oldAbs: string, newAbs: string): Promise<void> {
  const openDocs = vscode.workspace.textDocuments.filter(
    (doc) => doc.uri.scheme === "file" && doc.uri.fsPath === oldAbs
  );
  if (!openDocs.length) {
    return;
  }

  for (const doc of openDocs) {
    if (doc.isDirty) {
      await doc.save();
    }
  }

  const newDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(newAbs));
  for (const editor of vscode.window.visibleTextEditors) {
    if (editor.document.uri.fsPath === oldAbs) {
      await vscode.window.showTextDocument(newDoc, {
        viewColumn: editor.viewColumn,
        preview: false,
        preserveFocus: false
      });
    }
  }

  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input as { uri?: vscode.Uri } | undefined;
      if (input?.uri?.fsPath === oldAbs) {
        await vscode.window.tabGroups.close(tab);
      }
    }
  }
}
