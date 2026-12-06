import * as vscode from "vscode";
import { NoteDirectoryRecord, NoteRecord } from "../catalog/notes";
import { AgentSession } from "../history/types";
import { t } from "../i18n";
import { relativeTime } from "../util/relativeTime";
import { ownerRelDir } from "./notesPaths";
import { NotesStore } from "./notesStore";
import { gtdStatusLabel } from "../gtd/gtdTree";
import {
  matchesProjectScope,
  noteMatchesProjectScope,
  ProjectFilterScope
} from "../filter/projectFilter";

export type NotesTreeNode =
  | { kind: "libraryRoot"; notes: NoteRecord[]; folders: NoteDirectoryRecord[] }
  | { kind: "projectsRoot" }
  | { kind: "sessionsRoot" }
  | { kind: "archivedRoot"; totalCount: number }
  | {
      kind: "project";
      projectPath: string;
      relDir: string;
      notes: NoteRecord[];
      folders: NoteDirectoryRecord[];
      archived?: boolean;
    }
  | {
      kind: "session";
      provider: string;
      sessionId: string;
      projectPath?: string;
      title?: string;
      relDir: string;
      notes: NoteRecord[];
      folders: NoteDirectoryRecord[];
      archived?: boolean;
    }
  | {
      kind: "folder";
      dir: NoteDirectoryRecord;
      notes: NoteRecord[];
      folders: NoteDirectoryRecord[];
      archived?: boolean;
    }
  | { kind: "note"; note: NoteRecord; archived?: boolean }
  | { kind: "empty" }
  | { kind: "filterEmpty" };

export interface NotesDirectoryNodeInfo {
  relDir: string;
  name: string;
  scope: NoteRecord["scope"];
  archived: boolean;
  isOwnerRoot: boolean;
  projectPath?: string;
  provider?: string;
  sessionId?: string;
}

export class NotesTreeProvider implements vscode.TreeDataProvider<NotesTreeNode> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<
    NotesTreeNode | undefined | null | void
  >();
  readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private filterText = "";
  private projectFilter?: ProjectFilterScope;
  private sessionsByKey = new Map<string, AgentSession>();
  private projectDisplayName: (projectPath: string) => string = (p) => p;
  private filteredStateCache: FilteredNotesState | undefined;

  constructor(private readonly notesStore: NotesStore) {}

  setProjectFilter(filter?: ProjectFilterScope): void {
    this.projectFilter = filter;
    this.refresh();
  }

  setProjectDisplayName(resolver: (projectPath: string) => string): void {
    this.projectDisplayName = resolver;
    this.refresh();
  }

  setSessions(sessions: AgentSession[]): void {
    this.sessionsByKey = new Map(
      sessions.map((s) => [`${s.provider}:${s.id}`, s] as const)
    );
    this.refresh();
  }

  getFilter(): string {
    return this.filterText;
  }

  setFilter(text: string): void {
    this.filterText = text.trim();
    this.refresh();
  }

  clearFilter(): void {
    this.filterText = "";
    this.refresh();
  }

  refresh(): void {
    this.filteredStateCache = undefined;
    this.onDidChangeTreeDataEmitter.fire();
  }

  getNoteFromNode(node: unknown): NoteRecord | undefined {
    if (node && typeof node === "object" && "kind" in node && (node as NotesTreeNode).kind === "note") {
      return (node as Extract<NotesTreeNode, { kind: "note" }>).note;
    }
    return undefined;
  }

  getDirectoryFromNode(node: unknown): NotesDirectoryNodeInfo | undefined {
    if (!node || typeof node !== "object" || !("kind" in node)) {
      return undefined;
    }
    const n = node as NotesTreeNode;
    if (n.kind === "project") {
      return {
        relDir: n.relDir,
        name: this.projectDisplayName(n.projectPath),
        scope: "project",
        archived: Boolean(n.archived),
        isOwnerRoot: true,
        projectPath: n.projectPath
      };
    }
    if (n.kind === "session") {
      const session = this.sessionsByKey.get(`${n.provider}:${n.sessionId}`);
      return {
        relDir: n.relDir,
        name: session?.title || n.title || n.sessionId,
        scope: "session",
        archived: Boolean(n.archived),
        isOwnerRoot: true,
        provider: n.provider,
        sessionId: n.sessionId,
        projectPath: n.projectPath ?? session?.projectPath
      };
    }
    if (n.kind === "folder") {
      return {
        relDir: n.dir.relDir,
        name: n.dir.name,
        scope: n.dir.scope,
        archived: Boolean(n.archived ?? n.dir.archivedAtMs !== undefined),
        isOwnerRoot: false,
        projectPath: n.dir.projectPath,
        provider: n.dir.provider,
        sessionId: n.dir.agentSessionId
      };
    }
    return undefined;
  }

  getTreeItem(element: NotesTreeNode): vscode.TreeItem {
    switch (element.kind) {
      case "libraryRoot": {
        const item = new vscode.TreeItem(
          t("tree.notes.libraryRoot"),
          vscode.TreeItemCollapsibleState.Expanded
        );
        item.description = `${element.notes.length + element.folders.length}`;
        item.iconPath = new vscode.ThemeIcon("notebook");
        item.contextValue = "agentResume.notes.libraryRoot";
        item.id = "agentResume.notes.libraryRoot";
        return item;
      }
      case "projectsRoot": {
        const item = new vscode.TreeItem(
          t("tree.notes.projectsRoot"),
          vscode.TreeItemCollapsibleState.Expanded
        );
        item.iconPath = new vscode.ThemeIcon("folder-library");
        item.contextValue = "agentResume.notes.projectsRoot";
        item.id = "agentResume.notes.projectsRoot";
        return item;
      }
      case "sessionsRoot": {
        const item = new vscode.TreeItem(
          t("tree.notes.sessionsRoot"),
          vscode.TreeItemCollapsibleState.Expanded
        );
        item.iconPath = new vscode.ThemeIcon("comment-discussion");
        item.contextValue = "agentResume.notes.sessionsRoot";
        item.id = "agentResume.notes.sessionsRoot";
        return item;
      }
      case "archivedRoot": {
        const item = new vscode.TreeItem(
          t("tree.archived"),
          vscode.TreeItemCollapsibleState.Collapsed
        );
        item.description = element.totalCount ? `${element.totalCount}` : undefined;
        item.iconPath = new vscode.ThemeIcon("archive");
        item.contextValue = "agentResume.notes.archivedRoot";
        item.id = "agentResume.notes.archivedRoot";
        return item;
      }
      case "project": {
        const item = new vscode.TreeItem(
          this.projectDisplayName(element.projectPath),
          vscode.TreeItemCollapsibleState.Collapsed
        );
        const total = element.notes.length + element.folders.length;
        item.description = `${total}`;
        item.iconPath = new vscode.ThemeIcon(element.archived ? "archive" : "folder");
        item.contextValue = element.archived
          ? "agentResume.notes.project.archived"
          : "agentResume.notes.project";
        item.id = `agentResume.notes.project:${element.archived ? "archived:" : ""}${element.relDir}`;
        item.tooltip = element.projectPath;
        return item;
      }
      case "session": {
        const session = this.sessionsByKey.get(`${element.provider}:${element.sessionId}`);
        const label = session?.title || element.title || element.sessionId;
        const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Collapsed);
        const projectLabel = element.projectPath
          ? this.projectDisplayName(element.projectPath)
          : session?.projectPath
            ? this.projectDisplayName(session.projectPath)
            : undefined;
        item.description = [element.provider, projectLabel].filter(Boolean).join(" · ");
        item.iconPath = new vscode.ThemeIcon(element.archived ? "archive" : "comment");
        item.contextValue = element.archived
          ? "agentResume.notes.session.archived"
          : "agentResume.notes.session";
        item.id = `agentResume.notes.session:${element.archived ? "archived:" : ""}${element.relDir}`;
        if (!session) {
          item.tooltip = t("tree.notes.orphanedSessionTooltip");
        }
        return item;
      }
      case "folder": {
        const item = new vscode.TreeItem(element.dir.name, vscode.TreeItemCollapsibleState.Collapsed);
        const total = element.notes.length + element.folders.length;
        item.description = `${total}`;
        item.iconPath = new vscode.ThemeIcon(element.archived ? "archive" : "folder");
        item.contextValue = element.archived
          ? "agentResume.notes.folder.archived"
          : "agentResume.notes.folder";
        item.id = `agentResume.notes.folder:${element.archived ? "archived:" : ""}${element.dir.relDir}`;
        item.tooltip = element.dir.relDir;
        return item;
      }
      case "note": {
        const isArchived = Boolean(element.archived ?? element.note.archivedAtMs !== undefined);
        const item = new vscode.TreeItem(element.note.filename, vscode.TreeItemCollapsibleState.None);
        item.description = [
          element.note.gtdStatus ? gtdStatusLabel(element.note.gtdStatus) : undefined,
          relativeTime(element.note.updatedAtMs)
        ]
          .filter(Boolean)
          .join(" · ");
        item.iconPath = new vscode.ThemeIcon(isArchived ? "archive" : "markdown");
        item.contextValue = isArchived
          ? "agentResume.notes.note.archived"
          : "agentResume.notes.note";
        item.id = `agentResume.notes.note:${element.note.noteId}`;
        item.command = {
          command: "agentResume.openNote",
          title: t("menu.notes.open"),
          arguments: [element]
        };
        item.tooltip = [
          element.note.title,
          element.note.relMdPath,
          element.note.contentPreview
        ]
          .filter(Boolean)
          .join("\n");
        return item;
      }
      case "empty": {
        const item = new vscode.TreeItem(t("tree.notes.empty"), vscode.TreeItemCollapsibleState.None);
        item.description = t("tree.notes.emptyDescription");
        item.iconPath = new vscode.ThemeIcon("info");
        return item;
      }
      case "filterEmpty": {
        const item = new vscode.TreeItem(t("tree.notes.filterEmpty"), vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon("search");
        return item;
      }
    }
  }

  getChildren(element?: NotesTreeNode): NotesTreeNode[] {
    // Memoized per refresh(): every node traversal used to re-filter all notes/dirs and
    // re-sort with a recursive mtime comparator.
    if (!this.filteredStateCache) {
      this.filteredStateCache = this.buildFilteredState();
    }
    const state = this.filteredStateCache;

    if (!element) {
      if (state.totalMatchedCount === 0) {
        return [this.filterText || this.projectFilter ? { kind: "filterEmpty" } : { kind: "empty" }];
      }
      const roots: NotesTreeNode[] = [];
      const hasLibraryItems = state.libraryFolders.length > 0 || state.libraryNotes.length > 0;
      if (!this.projectFilter || hasLibraryItems) {
        roots.push({
          kind: "libraryRoot",
          notes: state.libraryNotes,
          folders: state.libraryFolders
        });
      }
      roots.push({ kind: "projectsRoot" }, { kind: "sessionsRoot" });
      if (state.archivedTopNodes.length > 0) {
        roots.push({ kind: "archivedRoot", totalCount: state.archivedTopNodes.length });
      }
      return roots;
    }

    if (element.kind === "libraryRoot") {
      return [
        ...element.folders.map((dir) => this.buildFolderNode(dir, false, state)),
        ...element.notes.map((note) => ({ kind: "note" as const, note, archived: false }))
      ];
    }

    if (element.kind === "projectsRoot") {
      return state.activeProjectNodes;
    }

    if (element.kind === "sessionsRoot") {
      return state.activeSessionNodes;
    }

    if (element.kind === "archivedRoot") {
      return state.archivedTopNodes;
    }

    if (element.kind === "project" || element.kind === "session" || element.kind === "folder") {
      const archived = Boolean(element.archived);
      return [
        ...element.folders.map((dir) => this.buildFolderNode(dir, archived, state)),
        ...element.notes.map((note) => ({ kind: "note" as const, note, archived }))
      ];
    }

    return [];
  }

  private buildFolderNode(
    dir: NoteDirectoryRecord,
    archived: boolean,
    state: FilteredNotesState
  ): Extract<NotesTreeNode, { kind: "folder" }> {
    const childDirs = (archived ? state.archivedSubDirsByParent : state.activeSubDirsByParent).get(
      dir.relDir
    ) ?? [];
    const childNotes = (archived ? state.archivedNotesByDir : state.activeNotesByDir).get(dir.relDir) ?? [];
    return {
      kind: "folder",
      dir,
      folders: childDirs,
      notes: childNotes,
      archived
    };
  }

  private buildFilteredState(): FilteredNotesState {
    const allNotes = this.notesStore.getAllNotes();
    const allDirs = this.notesStore.getAllDirectories();
    const dirByRel = new Map(allDirs.map((d) => [d.relDir, d]));

    // 1. Apply project filter
    let scopedNotes = allNotes;
    let scopedDirs = allDirs;
    if (this.projectFilter) {
      const filter = this.projectFilter;
      scopedNotes = allNotes.filter((note) =>
        noteMatchesProjectScope(
          note,
          filter,
          (provider, sessionId) => this.sessionsByKey.get(`${provider}:${sessionId}`)?.projectPath
        )
      );
      const libraryNoteDirs = new Set<string>();
      for (const note of scopedNotes) {
        if (note.scope === "library") {
          let cur: string | undefined = note.relDir;
          while (cur && cur !== "library") {
            libraryNoteDirs.add(cur);
            cur = dirByRel.get(cur)?.parentRelDir;
          }
        }
      }
      scopedDirs = allDirs.filter((dir) => {
        if (dir.scope === "project") {
          return matchesProjectScope(dir.projectPath, filter);
        }
        if (dir.scope === "session") {
          const proj =
            dir.projectPath ??
            (dir.provider && dir.agentSessionId
              ? this.sessionsByKey.get(`${dir.provider}:${dir.agentSessionId}`)?.projectPath
              : undefined);
          return matchesProjectScope(proj, filter);
        }
        return libraryNoteDirs.has(dir.relDir);
      });
    }

    // 2. Apply text filter (retain matching notes AND matching directories plus their ancestor folders)
    let matchedNotes = scopedNotes;
    let matchedDirs = scopedDirs;
    if (this.filterText) {
      const q = this.filterText.toLowerCase();
      matchedNotes = scopedNotes.filter((note) => {
        const session =
          note.provider && note.agentSessionId
            ? this.sessionsByKey.get(`${note.provider}:${note.agentSessionId}`)
            : undefined;
        const haystack = [
          note.filename,
          note.title,
          note.contentPreview,
          note.relDir,
          note.projectPath,
          note.projectPath ? this.projectDisplayName(note.projectPath) : undefined,
          note.provider,
          note.agentSessionId,
          session?.title
        ]
          .filter(Boolean)
          .join("\n")
          .toLowerCase();
        return haystack.includes(q);
      });

      const directMatchedDirs = new Set<string>();
      for (const dir of scopedDirs) {
        const session =
          dir.provider && dir.agentSessionId
            ? this.sessionsByKey.get(`${dir.provider}:${dir.agentSessionId}`)
            : undefined;
        const haystack = [
          dir.name,
          dir.relDir,
          dir.projectPath,
          dir.projectPath ? this.projectDisplayName(dir.projectPath) : undefined,
          dir.provider,
          dir.agentSessionId,
          session?.title
        ]
          .filter(Boolean)
          .join("\n")
          .toLowerCase();
        if (haystack.includes(q)) {
          directMatchedDirs.add(dir.relDir);
        }
      }

      // If an owner/parent folder matched directly, keep its descendants too?
      // Keeping matched notes + directly matched folders + ancestors of all kept items.
      const keepDirSet = new Set<string>(directMatchedDirs);
      const addAncestors = (startRelDir: string | undefined) => {
        let cur = startRelDir;
        while (cur && cur !== "library") {
          keepDirSet.add(cur);
          cur = dirByRel.get(cur)?.parentRelDir;
        }
      };
      for (const note of matchedNotes) {
        addAncestors(note.relDir);
      }
      for (const relDir of directMatchedDirs) {
        addAncestors(dirByRel.get(relDir)?.parentRelDir);
      }
      // Include descendant notes/dirs when a folder name directly matched
      if (directMatchedDirs.size > 0) {
        const extraNotes: NoteRecord[] = [];
        const matchedIds = new Set(matchedNotes.map((n) => n.noteId));
        for (const note of scopedNotes) {
          if (matchedIds.has(note.noteId)) continue;
          if ([...directMatchedDirs].some((d) => note.relDir === d || note.relDir.startsWith(`${d}/`))) {
            extraNotes.push(note);
          }
        }
        matchedNotes = [...matchedNotes, ...extraNotes];
        for (const dir of scopedDirs) {
          if ([...directMatchedDirs].some((d) => dir.relDir.startsWith(`${d}/`))) {
            keepDirSet.add(dir.relDir);
          }
        }
      }

      matchedDirs = scopedDirs.filter((d) => keepDirSet.has(d.relDir));
    }

    const archivedDirSet = new Set(
      matchedDirs.filter((d) => d.archivedAtMs !== undefined).map((d) => d.relDir)
    );

    const activeNotesByDir = new Map<string, NoteRecord[]>();
    const archivedNotesByDir = new Map<string, NoteRecord[]>();
    for (const note of matchedNotes) {
      const isArchived = note.archivedAtMs !== undefined || archivedDirSet.has(note.relDir);
      const map = isArchived ? archivedNotesByDir : activeNotesByDir;
      const list = map.get(note.relDir) ?? [];
      list.push(note);
      map.set(note.relDir, list);
    }
    for (const list of activeNotesByDir.values()) {
      list.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    }
    for (const list of archivedNotesByDir.values()) {
      list.sort((a, b) => (b.archivedAtMs ?? b.updatedAtMs) - (a.archivedAtMs ?? a.updatedAtMs));
    }

    const activeSubDirsByParent = new Map<string, NoteDirectoryRecord[]>();
    const archivedSubDirsByParent = new Map<string, NoteDirectoryRecord[]>();
    const projectOwnerDirs = new Map<string, NoteDirectoryRecord>();
    const sessionOwnerDirs = new Map<string, NoteDirectoryRecord>();

    for (const dir of matchedDirs) {
      if (!dir.parentRelDir) {
        if (dir.scope === "project" && dir.projectPath) {
          projectOwnerDirs.set(dir.relDir, dir);
        } else if (dir.scope === "session" && dir.provider && dir.agentSessionId) {
          sessionOwnerDirs.set(dir.relDir, dir);
        }
        continue;
      }
      const isArchived = dir.archivedAtMs !== undefined;
      const map = isArchived ? archivedSubDirsByParent : activeSubDirsByParent;
      const list = map.get(dir.parentRelDir) ?? [];
      list.push(dir);
      map.set(dir.parentRelDir, list);
    }
    for (const list of activeSubDirsByParent.values()) {
      list.sort((a, b) => a.name.localeCompare(b.name));
    }
    for (const list of archivedSubDirsByParent.values()) {
      list.sort((a, b) => (b.archivedAtMs ?? b.updatedAtMs) - (a.archivedAtMs ?? a.updatedAtMs));
    }

    // Defensive synthesis for notes whose owner directory wasn't yet in note_directories
    for (const note of matchedNotes) {
      if (note.scope === "project" && note.projectPath) {
        const rel = ownerRelDir({ scope: "project", projectPath: note.projectPath });
        if (!projectOwnerDirs.has(rel)) {
          projectOwnerDirs.set(rel, {
            relDir: rel,
            scope: "project",
            ownerRelDir: rel,
            name: this.projectDisplayName(note.projectPath),
            projectPath: note.projectPath,
            createdAtMs: note.createdAtMs,
            updatedAtMs: note.updatedAtMs
          });
        }
      } else if (note.scope === "session" && note.provider && note.agentSessionId) {
        const rel = ownerRelDir({
          scope: "session",
          provider: note.provider as AgentSession["provider"],
          sessionId: note.agentSessionId,
          projectPath: note.projectPath
        });
        if (!sessionOwnerDirs.has(rel)) {
          sessionOwnerDirs.set(rel, {
            relDir: rel,
            scope: "session",
            ownerRelDir: rel,
            name: note.agentSessionId,
            provider: note.provider,
            agentSessionId: note.agentSessionId,
            projectPath: note.projectPath,
            createdAtMs: note.createdAtMs,
            updatedAtMs: note.updatedAtMs
          });
        }
      }
    }

    // Each subtree's latest mtime is computed once (memoized recursion) instead of
    // re-walking the tree inside every sort comparison.
    const subtreeMtimeCache = new Map<string, number>();
    const latestSubtreeMtime = (relDir: string, archived: boolean): number => {
      const cacheKey = `${archived ? "a" : "n"}\u0000${relDir}`;
      const cached = subtreeMtimeCache.get(cacheKey);
      if (cached !== undefined) {
        return cached;
      }
      const notes = (archived ? archivedNotesByDir : activeNotesByDir).get(relDir) ?? [];
      const subdirs = (archived ? archivedSubDirsByParent : activeSubDirsByParent).get(relDir) ?? [];
      let max = notes[0]?.updatedAtMs ?? 0;
      for (const sub of subdirs) {
        max = Math.max(max, sub.updatedAtMs, latestSubtreeMtime(sub.relDir, archived));
      }
      subtreeMtimeCache.set(cacheKey, max);
      return max;
    };

    const hasSubtreeContent = (relDir: string, archived: boolean): boolean => {
      const notes = (archived ? archivedNotesByDir : activeNotesByDir).get(relDir) ?? [];
      if (notes.length > 0) return true;
      const subdirs = (archived ? archivedSubDirsByParent : activeSubDirsByParent).get(relDir) ?? [];
      return subdirs.length > 0;
    };

    const activeProjectNodes: Array<Extract<NotesTreeNode, { kind: "project" }>> = [];
    const archivedProjectNodes: Array<Extract<NotesTreeNode, { kind: "project" }>> = [];
    for (const dir of projectOwnerDirs.values()) {
      if (!dir.projectPath) continue;
      if (archivedDirSet.has(dir.relDir)) {
        archivedProjectNodes.push({
          kind: "project",
          projectPath: dir.projectPath,
          relDir: dir.relDir,
          notes: archivedNotesByDir.get(dir.relDir) ?? [],
          folders: archivedSubDirsByParent.get(dir.relDir) ?? [],
          archived: true
        });
      } else if (hasSubtreeContent(dir.relDir, false)) {
        activeProjectNodes.push({
          kind: "project",
          projectPath: dir.projectPath,
          relDir: dir.relDir,
          notes: activeNotesByDir.get(dir.relDir) ?? [],
          folders: activeSubDirsByParent.get(dir.relDir) ?? [],
          archived: false
        });
      }
    }
    activeProjectNodes.sort(
      (a, b) => latestSubtreeMtime(b.relDir, false) - latestSubtreeMtime(a.relDir, false)
    );

    const activeSessionNodes: Array<Extract<NotesTreeNode, { kind: "session" }>> = [];
    const archivedSessionNodes: Array<Extract<NotesTreeNode, { kind: "session" }>> = [];
    for (const dir of sessionOwnerDirs.values()) {
      if (!dir.provider || !dir.agentSessionId) continue;
      const session = this.sessionsByKey.get(`${dir.provider}:${dir.agentSessionId}`);
      if (archivedDirSet.has(dir.relDir)) {
        archivedSessionNodes.push({
          kind: "session",
          provider: dir.provider,
          sessionId: dir.agentSessionId,
          projectPath: dir.projectPath ?? session?.projectPath,
          title: session?.title,
          relDir: dir.relDir,
          notes: archivedNotesByDir.get(dir.relDir) ?? [],
          folders: archivedSubDirsByParent.get(dir.relDir) ?? [],
          archived: true
        });
      } else if (hasSubtreeContent(dir.relDir, false)) {
        activeSessionNodes.push({
          kind: "session",
          provider: dir.provider,
          sessionId: dir.agentSessionId,
          projectPath: dir.projectPath ?? session?.projectPath,
          title: session?.title,
          relDir: dir.relDir,
          notes: activeNotesByDir.get(dir.relDir) ?? [],
          folders: activeSubDirsByParent.get(dir.relDir) ?? [],
          archived: false
        });
      }
    }
    activeSessionNodes.sort(
      (a, b) => latestSubtreeMtime(b.relDir, false) - latestSubtreeMtime(a.relDir, false)
    );

    // Archived custom subdirectories whose parent is NOT archived
    const archivedTopFolders: Array<Extract<NotesTreeNode, { kind: "folder" }>> = [];
    for (const dir of matchedDirs) {
      if (!dir.parentRelDir) continue;
      if (!archivedDirSet.has(dir.relDir)) continue;
      if (archivedDirSet.has(dir.parentRelDir)) continue;
      archivedTopFolders.push({
        kind: "folder",
        dir,
        notes: archivedNotesByDir.get(dir.relDir) ?? [],
        folders: archivedSubDirsByParent.get(dir.relDir) ?? [],
        archived: true
      });
    }

    // Standalone archived notes whose immediate relDir is NOT archived
    const archivedStandaloneNotes: Array<Extract<NotesTreeNode, { kind: "note" }>> = [];
    for (const note of matchedNotes) {
      if (note.archivedAtMs !== undefined && !archivedDirSet.has(note.relDir)) {
        archivedStandaloneNotes.push({ kind: "note", note, archived: true });
      }
    }
    archivedStandaloneNotes.sort(
      (a, b) => (b.note.archivedAtMs ?? b.note.updatedAtMs) - (a.note.archivedAtMs ?? a.note.updatedAtMs)
    );

    const archivedTopNodes: NotesTreeNode[] = [
      ...archivedProjectNodes,
      ...archivedSessionNodes,
      ...archivedTopFolders,
      ...archivedStandaloneNotes
    ];

    const libraryNotes = activeNotesByDir.get("library") ?? [];
    const libraryFolders = activeSubDirsByParent.get("library") ?? [];

    return {
      totalMatchedCount: matchedNotes.length + matchedDirs.length,
      libraryNotes,
      libraryFolders,
      activeProjectNodes,
      activeSessionNodes,
      activeNotesByDir,
      archivedNotesByDir,
      activeSubDirsByParent,
      archivedSubDirsByParent,
      archivedTopNodes
    };
  }
}

interface FilteredNotesState {
  totalMatchedCount: number;
  libraryNotes: NoteRecord[];
  libraryFolders: NoteDirectoryRecord[];
  activeProjectNodes: Array<Extract<NotesTreeNode, { kind: "project" }>>;
  activeSessionNodes: Array<Extract<NotesTreeNode, { kind: "session" }>>;
  activeNotesByDir: Map<string, NoteRecord[]>;
  archivedNotesByDir: Map<string, NoteRecord[]>;
  activeSubDirsByParent: Map<string, NoteDirectoryRecord[]>;
  archivedSubDirsByParent: Map<string, NoteDirectoryRecord[]>;
  archivedTopNodes: NotesTreeNode[];
}
