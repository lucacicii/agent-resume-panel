import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { AcpChatTreeProvider } from "../acp/acpChatTree";
import { AcpSessionRecord } from "../acp/types";
import { NoteRecord } from "../catalog/notes";
import { AgentSession } from "../history/types";
import { t } from "../i18n";
import { GtdTreeProvider, gtdStatusLabel } from "../gtd/gtdTree";
import { GTD_STATUSES, type GtdStatus } from "../catalog/gtd";
import { SessionTreeProvider } from "../tree/sessionTree";
import { noteAssetsDirName } from "./noteNaming";
import { NoteOwner, ownerRelDir, validateNoteDirName } from "./notesPaths";
import { NotesStore } from "./notesStore";
import { NotesTreeProvider, NotesTreeNode } from "./notesTree";

async function openNoteRecord(notesStore: NotesStore, record: NoteRecord): Promise<void> {
  const abs = notesStore.absolutePath(record);
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(abs));
  await vscode.window.showTextDocument(document, { preview: false });
}

export async function openNoteCommand(
  notesStore: NotesStore,
  notesTree: NotesTreeProvider | undefined,
  node: unknown
): Promise<void> {
  const record =
    notesTree?.getNoteFromNode(node) ??
    (node && typeof node === "object" && "noteId" in node ? (node as NoteRecord) : undefined);
  if (!record || !("noteId" in record)) {
    return;
  }
  const full = (await notesStore.getNote(record.noteId)) ?? (record as NoteRecord);
  await openNoteRecord(notesStore, full);
}

export async function openSessionNoteCommand(
  notesStore: NotesStore,
  tree: SessionTreeProvider,
  acpTree: AcpChatTreeProvider,
  gtdTree: GtdTreeProvider | undefined,
  nodeOrSession: unknown,
  onChanged?: () => void
): Promise<void> {
  const session = resolveSessionForNote(tree, acpTree, gtdTree, nodeOrSession);
  if (!session) {
    return;
  }

  const notes = (await notesStore.listSessionNotes(session)).filter(
    (n) => n.archivedAtMs === undefined
  );
  if (!notes.length) {
    const created = await notesStore.createSessionNote(session);
    await openNoteRecord(notesStore, created);
    onChanged?.();
    return;
  }

  if (notes.length === 1) {
    await openNoteRecord(notesStore, notes[0]);
    return;
  }

  const picked = await vscode.window.showQuickPick(
    notes.map((n) => ({
      label: n.filename,
      description: n.title,
      note: n
    })),
    { title: t("dialog.pickSessionNoteTitle"), placeHolder: t("dialog.pickNotePlaceholder") }
  );
  if (picked) {
    await openNoteRecord(notesStore, picked.note);
  }
}

export async function openProjectNoteCommand(
  notesStore: NotesStore,
  tree: SessionTreeProvider,
  acpTree: AcpChatTreeProvider,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  const projectPath = tree.getProjectFromNode(node) ?? acpTree.getProjectFromNode(node);
  if (!projectPath) {
    return;
  }

  const notes = (await notesStore.listProjectNotes(projectPath)).filter(
    (n) => n.archivedAtMs === undefined
  );
  if (!notes.length) {
    const created = await notesStore.createProjectNote(projectPath);
    await openNoteRecord(notesStore, created);
    onChanged?.();
    return;
  }

  if (notes.length === 1) {
    await openNoteRecord(notesStore, notes[0]);
    return;
  }

  const picked = await vscode.window.showQuickPick(
    notes.map((n) => ({
      label: n.filename,
      description: n.title,
      note: n
    })),
    { title: t("dialog.pickProjectNoteTitle"), placeHolder: t("dialog.pickNotePlaceholder") }
  );
  if (picked) {
    await openNoteRecord(notesStore, picked.note);
  }
}

export async function newSessionNoteCommand(
  notesStore: NotesStore,
  tree: SessionTreeProvider,
  acpTree: AcpChatTreeProvider,
  gtdTree: GtdTreeProvider | undefined,
  nodeOrSession: unknown,
  onChanged?: () => void
): Promise<void> {
  const session = resolveSessionForNote(tree, acpTree, gtdTree, nodeOrSession);
  if (!session) {
    return;
  }
  const created = await notesStore.createSessionNote(session);
  await openNoteRecord(notesStore, created);
  onChanged?.();
}

export async function newProjectNoteCommand(
  notesStore: NotesStore,
  tree: SessionTreeProvider,
  acpTree: AcpChatTreeProvider,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  const projectPath = tree.getProjectFromNode(node) ?? acpTree.getProjectFromNode(node);
  if (!projectPath) {
    return;
  }
  const created = await notesStore.createProjectNote(projectPath);
  await openNoteRecord(notesStore, created);
  onChanged?.();
}

export async function newNoteFromNotesViewCommand(
  notesStore: NotesStore,
  tree: SessionTreeProvider,
  notesTree: NotesTreeProvider,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  if (node && typeof node === "object" && "kind" in node) {
    const n = node as NotesTreeNode;
    if (n.kind === "libraryRoot") {
      const created = await notesStore.createLibraryNote();
      await openNoteRecord(notesStore, created);
      onChanged?.();
      return;
    }
    if (n.kind === "project") {
      const created = await notesStore.createProjectNote(n.projectPath);
      await openNoteRecord(notesStore, created);
      onChanged?.();
      return;
    }
    if (n.kind === "session") {
      const created = await notesStore.createSessionNote({
        provider: n.provider as AgentSession["provider"],
        id: n.sessionId,
        projectPath: n.projectPath ?? ""
      });
      await openNoteRecord(notesStore, created);
      onChanged?.();
      return;
    }
    if (n.kind === "folder") {
      const created = await notesStore.createNoteInDir(n.dir.relDir);
      await openNoteRecord(notesStore, created);
      onChanged?.();
      return;
    }
  }

  const choice = await vscode.window.showQuickPick(
    [
      { label: t("dialog.newNoteKindLibrary"), noteKind: "library" as const },
      { label: t("dialog.newNoteKindProject"), noteKind: "project" as const },
      { label: t("dialog.newNoteKindSession"), noteKind: "session" as const }
    ],
    { title: t("dialog.newNoteTitle") }
  );
  if (!choice) {
    return;
  }

  if (choice.noteKind === "library") {
    const created = await notesStore.createLibraryNote();
    await openNoteRecord(notesStore, created);
    onChanged?.();
    return;
  }

  if (choice.noteKind === "project") {
    const projects = [...new Set(tree.getSessions().map((s) => s.projectPath).filter(Boolean))];
    const picked = await vscode.window.showQuickPick(
      projects.map((p) => ({ label: tree.getProjectDisplayName(p), description: p, path: p })),
      { title: t("dialog.pickProjectForNote"), placeHolder: t("dialog.pickNotePlaceholder") }
    );
    if (!picked) {
      return;
    }
    const created = await notesStore.createProjectNote(picked.path);
    await openNoteRecord(notesStore, created);
    onChanged?.();
    return;
  }

  const sessions = tree.getSessions();
  const picked = await vscode.window.showQuickPick(
    sessions.map((s) => ({
      label: s.title,
      description: `${s.provider} · ${tree.getProjectDisplayName(s.projectPath)}`,
      session: s
    })),
    { title: t("dialog.pickSessionForNote"), placeHolder: t("dialog.pickNotePlaceholder") }
  );
  if (!picked) {
    return;
  }
  const created = await notesStore.createSessionNote(picked.session);
  await openNoteRecord(notesStore, created);
  onChanged?.();
  void notesTree;
}

export async function importNotesCommand(
  notesStore: NotesStore,
  tree: SessionTreeProvider,
  notesTree: NotesTreeProvider,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  const targetDir = await resolveNoteImportTarget(notesStore, tree, node);
  if (!targetDir) {
    return;
  }

  const uris = await vscode.window.showOpenDialog({
    canSelectMany: true,
    canSelectFiles: true,
    canSelectFolders: true,
    openLabel: t("dialog.importNotesOpenLabel"),
    filters: { Markdown: ["md"] }
  });
  if (!uris?.length) {
    return;
  }

  const sourcePaths: string[] = [];
  for (const uri of uris) {
    const fsPath = uri.fsPath;
    try {
      const stat = await fs.stat(fsPath);
      if (stat.isDirectory()) {
        const entries = await fs.readdir(fsPath, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isFile() && entry.name.toLowerCase().endsWith(".md") && !entry.name.startsWith(".")) {
            sourcePaths.push(path.join(fsPath, entry.name));
          }
        }
      } else if (stat.isFile() && fsPath.toLowerCase().endsWith(".md")) {
        sourcePaths.push(fsPath);
      }
    } catch {
      // skip unreadable paths
    }
  }

  if (!sourcePaths.length) {
    vscode.window.showInformationMessage(t("notification.importNotesNoFiles"));
    return;
  }

  const result =
    "relDir" in targetDir
      ? await notesStore.importMarkdownFilesToDir(targetDir.relDir, sourcePaths)
      : await notesStore.importMarkdownFiles(targetDir, sourcePaths);
  onChanged?.();

  if (result.imported > 0 && result.errors.length === 0) {
    vscode.window.showInformationMessage(t("notification.importNotesSuccess", result.imported));
  } else if (result.imported > 0) {
    vscode.window.showWarningMessage(
      t("notification.importNotesPartial", result.imported, result.skipped, result.errors.length)
    );
  } else {
    const detail = result.errors[0] ? ` ${result.errors[0]}` : "";
    vscode.window.showErrorMessage(t("notification.importNotesFailed") + detail);
  }
  void notesTree;
}

async function resolveNoteImportTarget(
  notesStore: NotesStore,
  tree: SessionTreeProvider,
  node: unknown
): Promise<NoteOwner | { relDir: string } | undefined> {
  if (node && typeof node === "object" && "kind" in node) {
    const n = node as NotesTreeNode;
    if (n.kind === "libraryRoot") {
      return { scope: "library" };
    }
    if (n.kind === "project") {
      return { scope: "project", projectPath: n.projectPath };
    }
    if (n.kind === "session") {
      return {
        scope: "session",
        provider: n.provider as AgentSession["provider"],
        sessionId: n.sessionId,
        projectPath: n.projectPath
      };
    }
    if (n.kind === "folder") {
      return { relDir: n.dir.relDir };
    }
    if (n.kind === "note") {
      return { relDir: n.note.relDir };
    }
  }

  return pickNoteDestination(notesStore, tree, t("dialog.importNotesTitle"));
}

export async function setNoteGtdStatusCommand(
  notesStore: NotesStore,
  notesTree: NotesTreeProvider,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  const record = notesTree.getNoteFromNode(node);
  if (!record) {
    return;
  }
  const picked = await vscode.window.showQuickPick<
    { label: string; description?: string; status?: GtdStatus }
  >(
    [
      ...GTD_STATUSES.map((status) => ({
        label: gtdStatusLabel(status),
        description: record.gtdStatus === status ? t("dialog.setGtdStatusCurrent") : undefined,
        status
      })),
      { label: t("menu.notes.clearGtdStatus") }
    ],
    {
      title: t("dialog.setGtdStatusTitle"),
      placeHolder: t("dialog.setGtdStatusPlaceholder")
    }
  );
  if (!picked) {
    return;
  }

  const updated = picked.status
    ? await notesStore.setNoteGtdStatus(record.noteId, picked.status)
    : await notesStore.clearNoteGtdStatus(record.noteId);
  onChanged?.();
  vscode.window.showInformationMessage(
    picked.status
      ? t("notification.gtdStatusSet", gtdStatusLabel(updated.gtdStatus!))
      : t("notification.gtdStatusCleared")
  );
}

export async function moveNoteCommand(
  notesStore: NotesStore,
  tree: SessionTreeProvider,
  notesTree: NotesTreeProvider,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  const note =
    node && typeof node === "object" && "kind" in node && (node as NotesTreeNode).kind === "note"
      ? (node as Extract<NotesTreeNode, { kind: "note" }>).note
      : undefined;
  if (!note || note.filename === "todolist.md") {
    return;
  }

  const target = await pickNoteDestination(notesStore, tree, t("dialog.moveNoteTitle"));
  if (!target) {
    return;
  }

  const updated = await notesStore.moveNote(note.noteId, target);
  await openNoteRecord(notesStore, updated);
  onChanged?.();
  void notesTree;
}

async function pickNoteOwnerTarget(
  tree: SessionTreeProvider,
  title: string
): Promise<NoteOwner | undefined> {
  const choice = await vscode.window.showQuickPick(
    [
      { label: t("dialog.newNoteKindLibrary"), noteKind: "library" as const },
      { label: t("dialog.newNoteKindProject"), noteKind: "project" as const },
      { label: t("dialog.newNoteKindSession"), noteKind: "session" as const }
    ],
    { title }
  );
  if (!choice) {
    return undefined;
  }
  if (choice.noteKind === "library") {
    return { scope: "library" };
  }
  if (choice.noteKind === "project") {
    const projects = [...new Set(tree.getSessions().map((s) => s.projectPath).filter(Boolean))];
    const picked = await vscode.window.showQuickPick(
      projects.map((p) => ({ label: tree.getProjectDisplayName(p), description: p, path: p })),
      { title: t("dialog.pickProjectForNote"), placeHolder: t("dialog.pickNotePlaceholder") }
    );
    if (!picked) {
      return undefined;
    }
    return { scope: "project", projectPath: picked.path };
  }
  const sessions = tree.getSessions();
  const picked = await vscode.window.showQuickPick(
    sessions.map((s) => ({
      label: s.title,
      description: `${s.provider} · ${tree.getProjectDisplayName(s.projectPath)}`,
      session: s
    })),
    { title: t("dialog.pickSessionForNote"), placeHolder: t("dialog.pickNotePlaceholder") }
  );
  if (!picked) {
    return undefined;
  }
  return {
    scope: "session",
    provider: picked.session.provider,
    sessionId: picked.session.id,
    projectPath: picked.session.projectPath
  };
}

async function pickNoteDestination(
  notesStore: NotesStore,
  tree: SessionTreeProvider,
  title: string
): Promise<NoteOwner | { relDir: string } | undefined> {
  const owner = await pickNoteOwnerTarget(tree, title);
  if (!owner) {
    return undefined;
  }
  const ownerRootRel = ownerRelDir(owner);
  const subdirs = notesStore
    .getAllDirectories()
    .filter((d) => d.ownerRelDir === ownerRootRel && d.parentRelDir !== undefined && d.archivedAtMs === undefined)
    .sort((a, b) => a.relDir.localeCompare(b.relDir));
  if (subdirs.length === 0) {
    return owner;
  }
  const pickedDir = await vscode.window.showQuickPick<
    { label: string; description?: string; relDir?: string }
  >(
    [
      { label: t("dialog.noteFolderRootOption"), description: ownerRootRel },
      ...subdirs.map((d) => ({
        label: d.relDir.slice(ownerRootRel.length + 1),
        description: d.relDir,
        relDir: d.relDir
      }))
    ],
    { title: t("dialog.pickNoteFolderTitle"), placeHolder: t("dialog.pickNoteFolderPlaceholder") }
  );
  if (!pickedDir) {
    return undefined;
  }
  return pickedDir.relDir ? { relDir: pickedDir.relDir } : owner;
}

export async function archiveNoteCommand(
  notesStore: NotesStore,
  notesTree: NotesTreeProvider | undefined,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  const record = notesTree?.getNoteFromNode(node);
  if (!record) {
    return;
  }
  await notesStore.archiveNotes([record.noteId]);
  onChanged?.();
  vscode.window.showInformationMessage(t("notification.noteArchived"));
}

export async function unarchiveNoteCommand(
  notesStore: NotesStore,
  notesTree: NotesTreeProvider | undefined,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  const record = notesTree?.getNoteFromNode(node);
  if (!record) {
    return;
  }
  await notesStore.unarchiveNotes([record.noteId]);
  onChanged?.();
  vscode.window.showInformationMessage(t("notification.noteUnarchived"));
}

export async function archiveNoteFolderCommand(
  notesStore: NotesStore,
  notesTree: NotesTreeProvider | undefined,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  const dir = notesTree?.getDirectoryFromNode(node);
  if (!dir) {
    return;
  }
  const activeNotes = notesStore
    .getAllNotes()
    .filter(
      (n) =>
        n.archivedAtMs === undefined &&
        (n.relDir === dir.relDir || n.relDir.startsWith(`${dir.relDir}/`))
    );
  const archiveButton = t("dialog.buttonArchive");
  const confirm = await vscode.window.showWarningMessage(
    t("dialog.archiveNoteFolderConfirm", dir.name, String(activeNotes.length)),
    { modal: true },
    archiveButton
  );
  if (confirm !== archiveButton) {
    return;
  }
  await notesStore.archiveDirectory(dir.relDir);
  onChanged?.();
  vscode.window.showInformationMessage(t("notification.noteFolderArchived"));
}

export async function unarchiveNoteFolderCommand(
  notesStore: NotesStore,
  notesTree: NotesTreeProvider | undefined,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  const dir = notesTree?.getDirectoryFromNode(node);
  if (!dir) {
    return;
  }
  await notesStore.unarchiveDirectory(dir.relDir);
  onChanged?.();
  vscode.window.showInformationMessage(t("notification.noteFolderUnarchived"));
}

export async function newNoteFolderCommand(
  notesStore: NotesStore,
  tree: SessionTreeProvider,
  notesTree: NotesTreeProvider | undefined,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  let parent: NoteOwner | { relDir: string } | undefined;
  if (node && typeof node === "object" && "kind" in node) {
    const n = node as NotesTreeNode;
    if (n.kind === "libraryRoot") {
      parent = { scope: "library" };
    } else if (n.kind === "project") {
      parent = { scope: "project", projectPath: n.projectPath };
    } else if (n.kind === "session") {
      parent = {
        scope: "session",
        provider: n.provider as AgentSession["provider"],
        sessionId: n.sessionId,
        projectPath: n.projectPath
      };
    } else if (n.kind === "folder") {
      parent = { relDir: n.dir.relDir };
    } else if (n.kind === "note") {
      parent = { relDir: n.note.relDir };
    }
  }
  if (!parent) {
    parent = await pickNoteDestination(notesStore, tree, t("dialog.newNoteFolderParentTitle"));
  }
  if (!parent) {
    return;
  }

  const folderName = await vscode.window.showInputBox({
    title: t("dialog.newNoteFolderTitle"),
    prompt: t("dialog.newNoteFolderPrompt"),
    validateInput: (input) => {
      try {
        validateNoteDirName(input);
        return undefined;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
  });
  if (folderName === undefined) {
    return;
  }

  try {
    const created = await notesStore.createDirectory(parent, folderName);
    onChanged?.();
    vscode.window.showInformationMessage(t("notification.noteFolderCreated", created.name));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(t("notification.noteFolderActionFailed", message));
  }
  void notesTree;
}

export async function renameNoteFolderCommand(
  notesStore: NotesStore,
  notesTree: NotesTreeProvider | undefined,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  const dir = notesTree?.getDirectoryFromNode(node);
  if (!dir || dir.isOwnerRoot) {
    return;
  }

  const value = await vscode.window.showInputBox({
    title: t("dialog.renameNoteFolderTitle"),
    prompt: t("dialog.renameNoteFolderPrompt"),
    value: dir.name,
    validateInput: (input) => {
      try {
        validateNoteDirName(input);
        return undefined;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
  });
  if (value === undefined) {
    return;
  }

  try {
    const updated = await notesStore.renameDirectory(dir.relDir, value);
    onChanged?.();
    vscode.window.showInformationMessage(t("notification.noteFolderRenamed", updated.name));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(t("notification.noteFolderActionFailed", message));
  }
}

export async function deleteNoteFolderCommand(
  notesStore: NotesStore,
  notesTree: NotesTreeProvider | undefined,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  const dir = notesTree?.getDirectoryFromNode(node);
  if (!dir || dir.isOwnerRoot) {
    return;
  }

  const confirm = await vscode.window.showWarningMessage(
    t("dialog.deleteNoteFolderConfirm", dir.name),
    { modal: true },
    t("dialog.deleteNoteFolderButton")
  );
  if (confirm !== t("dialog.deleteNoteFolderButton")) {
    return;
  }

  await notesStore.deleteDirectory(dir.relDir);
  onChanged?.();
  vscode.window.showInformationMessage(t("notification.noteFolderDeleted"));
}

export async function deleteNoteCommand(
  notesStore: NotesStore,
  notesTree: NotesTreeProvider | undefined,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  const record = notesTree?.getNoteFromNode(node);
  if (!record) {
    return;
  }

  const confirm = await vscode.window.showWarningMessage(
    t("dialog.deleteNoteConfirm", record.filename),
    { modal: true },
    t("dialog.deleteNoteButton")
  );
  if (confirm !== t("dialog.deleteNoteButton")) {
    return;
  }

  await notesStore.deleteNote(record.noteId);
  onChanged?.();
  vscode.window.showInformationMessage(t("notification.noteDeleted"));
}

export async function renameNoteCommand(
  notesStore: NotesStore,
  notesTree: NotesTreeProvider | undefined,
  node: unknown,
  onChanged?: () => void
): Promise<void> {
  const record = notesTree?.getNoteFromNode(node);
  if (!record) {
    return;
  }

  const value = await vscode.window.showInputBox({
    title: t("dialog.renameNoteTitle"),
    prompt: t("dialog.renameNotePrompt"),
    value: record.filename,
    valueSelection: [0, record.filename.endsWith(".md") ? record.filename.length - 3 : record.filename.length],
    validateInput: (input) => {
      const trimmed = input.trim();
      if (!trimmed) {
        return t("dialog.renameNoteValidateEmpty");
      }
      if (/[\\/]/.test(trimmed)) {
        return t("dialog.renameNoteValidatePath");
      }
      return undefined;
    }
  });
  if (value === undefined) {
    return;
  }

  try {
    const updated = await notesStore.renameNote(record.noteId, value);
    onChanged?.();
    vscode.window.showInformationMessage(t("notification.noteRenamed", updated.filename));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(t("notification.noteRenameFailed", message));
  }
}

export async function deleteSessionNoteCommand(
  notesStore: NotesStore,
  tree: SessionTreeProvider,
  acpTree: AcpChatTreeProvider,
  gtdTree: GtdTreeProvider | undefined,
  nodeOrSession: unknown,
  onDeleted?: () => void
): Promise<void> {
  const session = resolveSessionForNote(tree, acpTree, gtdTree, nodeOrSession);
  if (!session) {
    return;
  }

  const notes = await notesStore.listSessionNotes(session);
  if (!notes.length) {
    vscode.window.showInformationMessage(t("notification.noNotesToDelete"));
    return;
  }

  const confirm = await vscode.window.showWarningMessage(
    t("dialog.deleteSessionNotesConfirm", session.title, String(notes.length)),
    { modal: true },
    t("dialog.deleteSessionNoteButton")
  );
  if (confirm !== t("dialog.deleteSessionNoteButton")) {
    return;
  }

  await notesStore.deleteSessionNotes(session);
  onDeleted?.();
  vscode.window.showInformationMessage(t("notification.sessionNoteDeleted"));
}

export async function deleteProjectNoteCommand(
  notesStore: NotesStore,
  tree: SessionTreeProvider,
  acpTree: AcpChatTreeProvider,
  node: unknown,
  onDeleted?: () => void
): Promise<void> {
  const projectPath = tree.getProjectFromNode(node) ?? acpTree.getProjectFromNode(node);
  if (!projectPath) {
    return;
  }

  const notes = await notesStore.listProjectNotes(projectPath);
  if (!notes.length) {
    vscode.window.showInformationMessage(t("notification.noNotesToDelete"));
    return;
  }

  const label = tree.getProjectDisplayName(projectPath);
  const confirm = await vscode.window.showWarningMessage(
    t("dialog.deleteProjectNotesConfirm", label, String(notes.length)),
    { modal: true },
    t("dialog.deleteProjectNoteButton")
  );
  if (confirm !== t("dialog.deleteProjectNoteButton")) {
    return;
  }

  await notesStore.deleteProjectNotes(projectPath);
  onDeleted?.();
  vscode.window.showInformationMessage(t("notification.projectNoteDeleted"));
}

export async function filterNotesCommand(notesTree: NotesTreeProvider, treeView?: vscode.TreeView<NotesTreeNode>): Promise<void> {
  const value = await vscode.window.showInputBox({
    title: t("dialog.filterNotesTitle"),
    prompt: t("dialog.filterNotesPrompt"),
    value: notesTree.getFilter()
  });
  if (value === undefined) {
    return;
  }
  notesTree.setFilter(value);
  if (treeView) {
    treeView.message = value.trim() ? t("tree.notes.filterMessage", value.trim()) : undefined;
  }
}

export async function clearNotesFilterCommand(
  notesTree: NotesTreeProvider,
  treeView?: vscode.TreeView<NotesTreeNode>
): Promise<void> {
  notesTree.clearFilter();
  if (treeView) {
    treeView.message = undefined;
  }
}

export async function revealNoteInOsCommand(
  notesStore: NotesStore,
  notesTree: NotesTreeProvider | undefined,
  node: unknown
): Promise<void> {
  const record = notesTree?.getNoteFromNode(node);
  if (!record) {
    return;
  }
  await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(notesStore.absolutePath(record)));
}

export async function openNotesFolderCommand(notesStore: NotesStore): Promise<void> {
  const root = path.join(notesStore.getPanelHome(), "notes");
  await fs.mkdir(root, { recursive: true });
  await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(root));
}

export async function copyNotePathCommand(
  notesStore: NotesStore,
  notesTree: NotesTreeProvider | undefined,
  node: unknown
): Promise<void> {
  const record = notesTree?.getNoteFromNode(node);
  if (!record) {
    return;
  }
  await vscode.env.clipboard.writeText(notesStore.absolutePath(record));
  vscode.window.showInformationMessage(t("notification.notePathCopied"));
}

export async function insertNoteImageCommand(notesStore: NotesStore): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return;
  }
  const abs = editor.document.uri.fsPath;
  const notes = notesStore.getAllNotes();
  const record = notes.find((n) => notesStore.absolutePath(n) === abs);
  if (!record) {
    vscode.window.showWarningMessage(t("notification.insertImageNotANote"));
    return;
  }

  const uris = await vscode.window.showOpenDialog({
    canSelectMany: false,
    filters: { Images: ["png", "jpg", "jpeg", "gif", "webp", "svg"] }
  });
  if (!uris?.length) {
    return;
  }

  const source = uris[0];
  const assetsDir = await notesStore.ensureAssetsForNote(record);
  const base = path.basename(source.fsPath);
  const dest = path.join(assetsDir, base);
  await fs.copyFile(source.fsPath, dest);
  const rel = `./${noteAssetsDirName(record.filename)}/${base}`;
  const snippet = `![${base}](${rel})`;
  await editor.edit((builder) => {
    builder.insert(editor.selection.active, snippet);
  });
}

function resolveSessionForNote(
  tree: SessionTreeProvider,
  acpTree: AcpChatTreeProvider,
  gtdTree: GtdTreeProvider | undefined,
  nodeOrSession: unknown
): AgentSession | undefined {
  const fromTree = tree.getSessionFromNode(nodeOrSession) ?? gtdTree?.getSessionFromNode(nodeOrSession);
  if (fromTree) {
    return fromTree;
  }

  const record = acpTree.getRecordFromNode(nodeOrSession);
  if (record) {
    return acpRecordToSession(record);
  }

  if (isAgentSession(nodeOrSession)) {
    return nodeOrSession;
  }

  return undefined;
}

function acpRecordToSession(record: AcpSessionRecord): AgentSession {
  return {
    provider: "chat",
    id: record.id,
    title: record.title,
    projectPath: record.projectPath,
    updatedAt: record.updatedAt,
    acpProvider: record.provider,
    messageCount: record.messageCount
  };
}

function isAgentSession(value: unknown): value is AgentSession {
  return Boolean(
    value &&
      typeof value === "object" &&
      "provider" in value &&
      (value.provider === "codex" ||
        value.provider === "claude" ||
        value.provider === "agy" ||
        value.provider === "grok" ||
        value.provider === "opencode" ||
        value.provider === "pi" ||
        value.provider === "prime" ||
        value.provider === "omp" ||
        value.provider === "cursor" ||
        value.provider === "cursor-ide" ||
        value.provider === "alma" ||
        value.provider === "chat") &&
      "id" in value
  );
}
