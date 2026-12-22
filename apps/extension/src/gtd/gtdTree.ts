import * as vscode from "vscode";
import { GtdStatus, GTD_STATUSES } from "../catalog/gtd";
import { queryGtdCountsFromCatalog, queryGtdSessionsPage } from "../catalog/query";
import { AgentSession } from "../history";
import { t } from "../i18n";
import type { LlmOutputLanguage } from "@agent-resume/core/extension";
import { NoteRecord, NotesStore } from "../notes/notesStore";
import { buildSessionTreeItem, SessionTreeItemOptions } from "../tree/sessionTree";
import { matchesProjectScope, noteMatchesProjectScope, ProjectFilterScope } from "../filter/projectFilter";
import { relativeTime } from "../util/relativeTime";
import { SessionGtdStore } from "./sessionGtdStore";

const gtdInitialLimit = 20;
const gtdLimitStep = 20;

export type GtdTreeNode =
  | { kind: "status"; status: GtdStatus; count: number }
  | { kind: "session"; session: AgentSession }
  | { kind: "note"; note: NoteRecord }
  | { kind: "showMoreStatus"; status: GtdStatus; remaining: number }
  | { kind: "warning"; message: string }
  | { kind: "empty" }
  | { kind: "filterEmpty" };
export class GtdTreeProvider implements vscode.TreeDataProvider<GtdTreeNode> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<GtdTreeNode | undefined | null | void>();
  readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private sessions: AgentSession[] = [];
  private warnings: string[] = [];
  private sessionTreeOptions: SessionTreeItemOptions = {};
  private catalogConfig?: { dbPath: string; outputLanguage?: LlmOutputLanguage };
  private visibleCounts = new Map<GtdStatus, number>();
  private cachedSessionsByStatus = new Map<GtdStatus, AgentSession[]>();
  private sessionsByKey = new Map<string, AgentSession>();
  private projectFilter?: ProjectFilterScope;

  constructor(
    private readonly gtdStore: SessionGtdStore,
    private readonly notesStore?: NotesStore
  ) {}

  setSessionTreeOptions(options: SessionTreeItemOptions): void {
    this.sessionTreeOptions = options;
    this.onDidChangeTreeDataEmitter.fire();
  }

  setProjectFilter(filter?: ProjectFilterScope): void {
    this.projectFilter = filter;
    this.visibleCounts.clear();
    this.cachedSessionsByStatus.clear();
    this.onDidChangeTreeDataEmitter.fire();
  }

  getProjectFilter(): ProjectFilterScope | undefined {
    return this.projectFilter;
  }

  clearStatusCache(status: GtdStatus): void {
    this.visibleCounts.delete(status);
    this.cachedSessionsByStatus.delete(status);
  }

  setNoteSessions(sessions: AgentSession[]): void {
    this.sessionsByKey = new Map(sessions.map((session) => [`${session.provider}:${session.id}`, session]));
  }

  private getActiveTaggedNotes(): NoteRecord[] {
    if (!this.notesStore) {
      return [];
    }
    const archivedDirs = new Set(
      this.notesStore
        .getAllDirectories()
        .filter((dir) => dir.archivedAtMs !== undefined)
        .map((dir) => dir.relDir)
    );
    let activeNotes = this.notesStore
      .getAllNotes()
      .filter(
        (note) =>
          note.gtdStatus !== undefined &&
          note.archivedAtMs === undefined &&
          !archivedDirs.has(note.relDir)
      );

    if (this.projectFilter) {
      const filter = this.projectFilter;
      const resolveSessionProjectPath = (provider: string, sessionId: string) =>
        this.sessionsByKey.get(`${provider}:${sessionId}`)?.projectPath ??
        this.sessions.find((s) => s.provider === provider && s.id === sessionId)?.projectPath;
      activeNotes = activeNotes.filter((note) =>
        noteMatchesProjectScope(note, filter, resolveSessionProjectPath)
      );
    }

    return activeNotes.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  getActiveNotesForStatus(status: GtdStatus): NoteRecord[] {
    return this.getActiveTaggedNotes().filter((note) => note.gtdStatus === status);
  }

  private countNotesByStatus(): Record<GtdStatus, number> {
    const counts = Object.fromEntries(GTD_STATUSES.map((status) => [status, 0])) as Record<GtdStatus, number>;
    for (const note of this.getActiveTaggedNotes()) {
      if (note.gtdStatus) {
        counts[note.gtdStatus] += 1;
      }
    }
    return counts;
  }

  async getStatusBreakdown(status: GtdStatus): Promise<{ sessionCount: number; noteCount: number; total: number }> {
    const sessionCounts = this.catalogConfig
      ? await queryGtdCountsFromCatalog(this.catalogConfig.dbPath, this.projectFilter)
      : this.gtdStore.countByStatus(this.filteredMemorySessions());
    const sessionCount = sessionCounts[status];
    const noteCount = this.getActiveNotesForStatus(status).length;
    return {
      sessionCount,
      noteCount,
      total: sessionCount + noteCount
    };
  }

  async getStatusCount(status: GtdStatus): Promise<number> {
    return (await this.getStatusBreakdown(status)).total;
  }

  private filteredMemorySessions(): AgentSession[] {
    if (!this.projectFilter) {
      return this.sessions;
    }
    const filter = this.projectFilter;
    return this.sessions.filter((session) => matchesProjectScope(session.projectPath, filter));
  }

  setCatalogSource(config: { dbPath: string; outputLanguage?: LlmOutputLanguage; warnings?: string[] }): void {
    this.catalogConfig = { dbPath: config.dbPath, outputLanguage: config.outputLanguage };
    this.warnings = config.warnings ?? [];
    this.visibleCounts.clear();
    this.cachedSessionsByStatus.clear();
    this.onDidChangeTreeDataEmitter.fire();
  }

  setData(sessions: AgentSession[], warnings: string[] = []): void {
    this.catalogConfig = undefined;
    this.sessions = sessions;
    this.warnings = warnings;
    this.visibleCounts.clear();
    this.cachedSessionsByStatus.clear();
    this.onDidChangeTreeDataEmitter.fire();
  }

  showMoreStatus(status?: GtdStatus): void {
    if (!status) {
      return;
    }
    const current = this.visibleCounts.get(status) ?? gtdInitialLimit;
    this.visibleCounts.set(status, current + gtdLimitStep);
    this.onDidChangeTreeDataEmitter.fire();
  }

  refresh(): void {
    this.cachedSessionsByStatus.clear();
    this.onDidChangeTreeDataEmitter.fire();
  }

  getSessions(): AgentSession[] {
    if (!this.catalogConfig) {
      return this.sessions;
    }
    const all: AgentSession[] = [];
    for (const list of this.cachedSessionsByStatus.values()) {
      all.push(...list);
    }
    return all;
  }

  getSessionFromNode(node: unknown): AgentSession | undefined {
    if (isGtdSessionNode(node)) {
      return node.session;
    }
    return undefined;
  }

  getTreeItem(element: GtdTreeNode): vscode.TreeItem {
    switch (element.kind) {
      case "warning": {
        const item = new vscode.TreeItem(element.message, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon("warning");
        return item;
      }
      case "empty": {
        const item = new vscode.TreeItem(t("tree.gtd.noTaggedSessions"), vscode.TreeItemCollapsibleState.None);
        item.description = t("tree.gtd.noTaggedSessionsDescription");
        item.iconPath = new vscode.ThemeIcon("info");
        return item;
      }
      case "filterEmpty": {
        const item = new vscode.TreeItem(t("tree.currentProjectFilter.emptyGtd"), vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon("filter");
        return item;
      }
      case "status": {
        const item = new vscode.TreeItem(
          gtdStatusLabel(element.status),
          element.count > 0 ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None
        );
        item.description = `${element.count}`;
        item.id = `agentResume.gtd.${element.status}`;
        item.iconPath = new vscode.ThemeIcon(gtdStatusIcon(element.status));
        item.contextValue = `agentResume.gtdStatus.${element.status}`;
        return item;
      }
      case "session":
        return buildSessionTreeItem(element.session, this.sessionTreeOptions);
      case "note": {
        const item = new vscode.TreeItem(element.note.filename, vscode.TreeItemCollapsibleState.None);
        item.description = relativeTime(element.note.updatedAtMs);
        item.iconPath = new vscode.ThemeIcon("markdown");
        item.contextValue = "agentResume.notes.note";
        item.id = `agentResume.gtd.note:${element.note.noteId}`;
        item.command = {
          command: "agentResume.openNote",
          title: t("menu.notes.open"),
          arguments: [element]
        };
        item.tooltip = [element.note.title, element.note.relMdPath, element.note.contentPreview]
          .filter(Boolean)
          .join("\n");
        return item;
      }
      case "showMoreStatus": {
        const item = new vscode.TreeItem(t("tree.showMore"), vscode.TreeItemCollapsibleState.None);
        item.description = t("tree.showMoreDescription", element.remaining);
        item.tooltip = t("tree.showMoreTooltip");
        item.iconPath = new vscode.ThemeIcon("add");
        item.command = {
          command: "agentResume.showMoreGtdStatus",
          title: t("tree.showMoreCommandTitle"),
          arguments: [element.status]
        };
        return item;
      }
    }
  }

  async getChildren(element?: GtdTreeNode): Promise<GtdTreeNode[]> {
    if (!element) {
      const roots: GtdTreeNode[] = [];
      if (this.warnings.length) {
        roots.push(...this.warnings.map((message) => ({ kind: "warning" as const, message })));
      }

      const memorySessions = this.filteredMemorySessions();
      const sessionCounts = this.catalogConfig
        ? await queryGtdCountsFromCatalog(this.catalogConfig.dbPath, this.projectFilter)
        : this.gtdStore.countByStatus(memorySessions);
      const noteCounts = this.countNotesByStatus();
      const counts = Object.fromEntries(
        GTD_STATUSES.map((status) => [status, sessionCounts[status] + noteCounts[status]])
      ) as Record<GtdStatus, number>;
      const hasTagged = GTD_STATUSES.some((status) => counts[status] > 0);
      if (!hasTagged && !this.warnings.length) {
        roots.push(this.projectFilter ? { kind: "filterEmpty" } : { kind: "empty" });
      }

      roots.push(
        ...GTD_STATUSES.map((status) => ({
          kind: "status" as const,
          status,
          count: counts[status]
        }))
      );
      return roots;
    }

    if (element.kind === "status") {
      const limit = this.visibleCounts.get(element.status) ?? gtdInitialLimit;
      const notesForStatus = this.getActiveNotesForStatus(element.status);
      if (this.catalogConfig) {
        const page = await queryGtdSessionsPage(this.catalogConfig.dbPath, {
          status: element.status,
          limit,
          offset: 0,
          outputLanguage: this.catalogConfig.outputLanguage,
          projectFilter: this.projectFilter
        });
        this.cachedSessionsByStatus.set(element.status, page.sessions);
        return mergeGtdBucketNodes(page.sessions, page.total, notesForStatus, element.status, limit);
      }

      const allForStatus = this.gtdStore.sessionsForStatus(this.filteredMemorySessions(), element.status);
      return mergeGtdBucketNodes(
        allForStatus.slice(0, limit),
        allForStatus.length,
        notesForStatus,
        element.status,
        limit
      );
    }

    return [];
  }
}

function mergeGtdBucketNodes(
  sessions: AgentSession[],
  sessionTotal: number,
  notes: NoteRecord[],
  status: GtdStatus,
  limit: number
): GtdTreeNode[] {
  const combined: Array<{ sortMs: number; node: GtdTreeNode }> = [
    ...sessions.map((session) => ({
      sortMs: session.updatedAt,
      node: { kind: "session" as const, session }
    })),
    ...notes.slice(0, limit).map((note) => ({
      sortMs: note.updatedAtMs,
      node: { kind: "note" as const, note }
    }))
  ];
  combined.sort((a, b) => b.sortMs - a.sortMs);
  const visible = combined.slice(0, limit).map((entry) => entry.node);
  const total = sessionTotal + notes.length;
  const remaining = Math.max(0, total - visible.length);
  if (remaining > 0) {
    visible.push({ kind: "showMoreStatus", status, remaining });
  }
  return visible;
}

export function gtdStatusLabel(status: GtdStatus): string {
  return t(`tree.gtd.status.${status}`);
}

function gtdStatusIcon(status: GtdStatus): string {
  switch (status) {
    case "inbox":
      return "inbox";
    case "next":
      return "arrow-right";
    case "waiting":
      return "watch";
    case "someday":
      return "calendar";
    case "reference":
      return "book";
    case "done":
      return "pass-filled";
    default:
      return "tag";
  }
}

function isGtdSessionNode(node: unknown): node is Extract<GtdTreeNode, { kind: "session" }> {
  return Boolean(node && typeof node === "object" && "kind" in node && (node as GtdTreeNode).kind === "session");
}
