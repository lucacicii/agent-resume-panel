import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { AgentSession, basenameOrPath, compactPath } from "../history";
import { t } from "../i18n";
import { GtdStatus } from "../catalog/gtd";
import {
  CatalogProjectGroupSummary,
  queryArchivedProjects,
  queryArchivedProjectSessionsPage,
  queryProjectGroupSummaries,
  queryProjectSessionsPage,
  queryRecentSessionsPage,
  queryStandaloneArchivedSessionsPage,
  SessionKindFilter
} from "../catalog/query";
import { isFavoriteProject } from "../favorites/projectFavorites";
import { buildProjectFilterScope, matchesProjectScope, ProjectFilterScope } from "../filter/projectFilter";
import { LlmOutputLanguage } from "../llm/languages";
import { formatProjectLabel, pickProjectDisplayPath, projectGroupKey } from "../projects/projectAliases";
import { formatRuntimeStatusBadge, formatRuntimeStatusTooltip } from "../status/format";
import type { SessionRuntimeStatus } from "../status/types";
import { relativeTime } from "../util/relativeTime";
import { ProjectSessionSortMode, projectTreeItemId, sortSessionsForProject } from "./projectSessionSort";
import { DEFAULT_SECTION_ORDER, SectionKind } from "./sectionOrder";
import { agentIconPath, fallbackProviderCodicon } from "../icons/agentIcons";

type RootNode =
  | RecentRootNode
  | CurrentProjectRootNode
  | FavoritesRootNode
  | ProjectsRootNode
  | ArchivedRootNode
  | WarningNode
  | EmptyNode;
export type TreeNode =
  | RootNode
  | ProjectNode
  | SessionNode
  | ShowMoreRecentNode
  | ShowMoreProjectsNode
  | ShowMoreProjectSessionsNode
  | ShowMoreArchivedNode;
type SectionRootNode =
  | RecentRootNode
  | CurrentProjectRootNode
  | FavoritesRootNode
  | ProjectsRootNode
  | ArchivedRootNode;

const recentInitialLimit = 10;
const recentLimitStep = 10;
const projectsInitialLimit = 25;
const projectsLimitStep = 25;
const projectSessionsInitialLimit = 20;
const projectSessionsLimitStep = 20;
const archivedInitialLimit = 20;
const archivedLimitStep = 20;
const MESSAGE_COUNT_THRESHOLD = 10;

interface RecentRootNode {
  kind: "recentRoot";
}

interface CurrentProjectRootNode {
  kind: "currentProjectRoot";
}

interface FavoritesRootNode {
  kind: "favoritesRoot";
}

interface ProjectsRootNode {
  kind: "projectsRoot";
}

interface ArchivedRootNode {
  kind: "archivedRoot";
}

interface WarningNode {
  kind: "warning";
  message: string;
}

interface EmptyNode {
  kind: "empty";
  message?: string;
  description?: string;
}

interface ShowMoreRecentNode {
  kind: "showMoreRecent";
  remaining: number;
}

interface ShowMoreProjectsNode {
  kind: "showMoreProjects";
  remaining: number;
}

interface ShowMoreProjectSessionsNode {
  kind: "showMoreProjectSessions";
  projectKey: string;
  remaining: number;
}

interface ShowMoreArchivedNode {
  kind: "showMoreArchived";
  remaining: number;
}

export interface ProjectNode {
  kind: "project";
  projectPath: string;
  projectId?: string;
  groupKey?: string;
  sessionCount?: number;
  candidatePaths?: string[];
  sessions: AgentSession[];
  childProjects?: ProjectNode[];
  favorited?: boolean;
  archived?: boolean;
}

export interface SessionNode {
  kind: "session";
  session: AgentSession;
  showProjectName?: boolean;
}
export class SessionTreeProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<TreeNode | undefined | null | void>();
  readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private sessions: AgentSession[] = [];
  private warnings: string[] = [];
  private favoriteProjects: string[] = [];
  private sectionOrder: SectionKind[] = [...DEFAULT_SECTION_ORDER];
  private recentVisibleCount = recentInitialLimit;
  private projectsVisibleCount = projectsInitialLimit;
  private archivedVisibleCount = archivedInitialLimit;
  private projectSessionVisibleCounts = new Map<string, number>();
  private catalogConfig?: {
    dbPath: string;
    outputLanguage?: LlmOutputLanguage;
  };
  private cachedRecentSessions: AgentSession[] = [];
  private cachedRecentTotal = 0;
  private cachedArchivedTotal = 0;
  private cachedProjectGroups: CatalogProjectGroupSummary[] = [];
  private cachedProjectSessions = new Map<string, AgentSession[]>();
  private cachedArchivedProjectSessions = new Map<string, AgentSession[]>();
  private cachedArchivedStandaloneSessions: AgentSession[] = [];
  private favoriteDirectoryScanCache = new Map<string, string[]>();
  private nestProjectsByDirectory = true;
  private summaryOverrides = new Map<string, string>();
  private projectSessionSortMode: (projectPath: string) => ProjectSessionSortMode = () => "updatedDesc";
  private projectAliasResolver: (projectPath: string) => string | undefined = () => undefined;
  private gtdStatusResolver: (session: AgentSession) => string | undefined = () => undefined;
  private gtdRawStatusResolver: (session: AgentSession) => GtdStatus | undefined = () => undefined;
  private hasSessionNoteResolver: (session: AgentSession) => boolean = () => false;
  private hasProjectNoteResolver: (projectPath: string) => boolean = () => false;
  private runtimeStatusResolver: (session: AgentSession) => SessionRuntimeStatus | undefined = () => undefined;
  private projectFilter?: ProjectFilterScope;
  private workspaceRoots: string[] = [];
  private sessionKindFilter: SessionKindFilter = "all";

  constructor(private readonly extensionUri?: vscode.Uri) {}

  setProjectSessionSortMode(resolver: (projectPath: string) => ProjectSessionSortMode): void {
    this.projectSessionSortMode = resolver;
    this.onDidChangeTreeDataEmitter.fire();
  }

  setProjectAliasResolver(resolver: (projectPath: string) => string | undefined): void {
    this.projectAliasResolver = resolver;
    this.onDidChangeTreeDataEmitter.fire();
  }

  setGtdStatusResolver(resolver: (session: AgentSession) => string | undefined): void {
    this.gtdStatusResolver = resolver;
    this.onDidChangeTreeDataEmitter.fire();
  }

  setGtdRawStatusResolver(resolver: (session: AgentSession) => GtdStatus | undefined): void {
    this.gtdRawStatusResolver = resolver;
    this.onDidChangeTreeDataEmitter.fire();
  }

  setHasSessionNoteResolver(resolver: (session: AgentSession) => boolean): void {
    this.hasSessionNoteResolver = resolver;
    this.onDidChangeTreeDataEmitter.fire();
  }

  setHasProjectNoteResolver(resolver: (projectPath: string) => boolean): void {
    this.hasProjectNoteResolver = resolver;
    this.onDidChangeTreeDataEmitter.fire();
  }

  setRuntimeStatusResolver(resolver: (session: AgentSession) => SessionRuntimeStatus | undefined): void {
    this.runtimeStatusResolver = resolver;
    this.onDidChangeTreeDataEmitter.fire();
  }

  /**
   * Batched variant of the individual set*Resolver calls: assigns all resolvers and fires
   * onDidChangeTreeData exactly once instead of once per resolver.
   */
  setTreeResolvers(resolvers: {
    projectSessionSortMode?: (projectPath: string) => ProjectSessionSortMode;
    projectAliasResolver?: (projectPath: string) => string | undefined;
    gtdStatusResolver?: (session: AgentSession) => string | undefined;
    gtdRawStatusResolver?: (session: AgentSession) => GtdStatus | undefined;
    hasSessionNoteResolver?: (session: AgentSession) => boolean;
    hasProjectNoteResolver?: (projectPath: string) => boolean;
    runtimeStatusResolver?: (session: AgentSession) => SessionRuntimeStatus | undefined;
  }): void {
    if (resolvers.projectSessionSortMode) {
      this.projectSessionSortMode = resolvers.projectSessionSortMode;
    }
    if (resolvers.projectAliasResolver) {
      this.projectAliasResolver = resolvers.projectAliasResolver;
    }
    if (resolvers.gtdStatusResolver) {
      this.gtdStatusResolver = resolvers.gtdStatusResolver;
    }
    if (resolvers.gtdRawStatusResolver) {
      this.gtdRawStatusResolver = resolvers.gtdRawStatusResolver;
    }
    if (resolvers.hasSessionNoteResolver) {
      this.hasSessionNoteResolver = resolvers.hasSessionNoteResolver;
    }
    if (resolvers.hasProjectNoteResolver) {
      this.hasProjectNoteResolver = resolvers.hasProjectNoteResolver;
    }
    if (resolvers.runtimeStatusResolver) {
      this.runtimeStatusResolver = resolvers.runtimeStatusResolver;
    }
    this.onDidChangeTreeDataEmitter.fire();
  }

  getSessionGtdStatus(session: AgentSession): GtdStatus | undefined {
    return this.gtdRawStatusResolver(session);
  }

  getSessionGtdStatusLabel(session: AgentSession): string | undefined {
    return this.gtdStatusResolver(session);
  }

  getSessionTreeItemOptions(showProjectName = false): SessionTreeItemOptions {
    return {
      showProjectName,
      projectDisplayName: (projectPath) => this.getProjectDisplayName(projectPath),
      gtdStatusResolver: (session) => this.gtdStatusResolver(session),
      hasSessionNoteResolver: (session) => this.hasSessionNoteResolver(session),
      runtimeStatusResolver: (session) => this.runtimeStatusResolver(session),
      extensionUri: this.extensionUri
    };
  }

  hasProjectNote(projectPath: string): boolean {
    return this.hasProjectNoteResolver(projectPath);
  }

  getProjectDisplayName(projectPath: string): string {
    return formatProjectLabel(projectPath, this.projectAliasResolver(projectPath));
  }

  setCatalogSource(config: {
    dbPath: string;
    outputLanguage?: LlmOutputLanguage;
    warnings?: string[];
  }): void {
    this.catalogConfig = {
      dbPath: config.dbPath,
      outputLanguage: config.outputLanguage
    };
    this.warnings = config.warnings ?? [];
    this.recentVisibleCount = recentInitialLimit;
    this.projectsVisibleCount = projectsInitialLimit;
    this.archivedVisibleCount = archivedInitialLimit;
    this.projectSessionVisibleCounts.clear();
    this.cachedProjectSessions.clear();
    this.cachedArchivedProjectSessions.clear();
    this.cachedArchivedStandaloneSessions = [];
    this.queryDedupCache.clear();
    this.invalidateSessionsCache();
    this.onDidChangeTreeDataEmitter.fire();
  }

  setProjectFilter(filter?: ProjectFilterScope): void {
    this.projectFilter = filter;
    this.recentVisibleCount = recentInitialLimit;
    this.projectsVisibleCount = projectsInitialLimit;
    this.archivedVisibleCount = archivedInitialLimit;
    this.projectSessionVisibleCounts.clear();
    this.cachedProjectSessions.clear();
    this.cachedArchivedProjectSessions.clear();
    this.cachedArchivedStandaloneSessions = [];
    this.queryDedupCache.clear();
    this.invalidateSessionsCache();
    this.onDidChangeTreeDataEmitter.fire();
  }

  setWorkspaceRoots(roots: string[]): void {
    this.workspaceRoots = roots.map((r) => r.trim()).filter(Boolean);
    this.onDidChangeTreeDataEmitter.fire();
  }

  setSessionKindFilter(filter: SessionKindFilter): void {
    if (this.sessionKindFilter === filter) {
      return;
    }
    this.sessionKindFilter = filter;
    this.recentVisibleCount = recentInitialLimit;
    this.projectsVisibleCount = projectsInitialLimit;
    this.archivedVisibleCount = archivedInitialLimit;
    this.projectSessionVisibleCounts.clear();
    this.cachedProjectSessions.clear();
    this.cachedArchivedProjectSessions.clear();
    this.cachedArchivedStandaloneSessions = [];
    this.queryDedupCache.clear();
    this.invalidateSessionsCache();
    this.onDidChangeTreeDataEmitter.fire();
  }

  getSessionKindFilter(): SessionKindFilter {
    return this.sessionKindFilter;
  }

  private emptyFilterMessage(): string | undefined {
    if (this.projectFilter) {
      if (this.sessionKindFilter === "acp") {
        return t("tree.currentProjectFilter.emptyAcp");
      }
      return t("tree.currentProjectFilter.emptySessions");
    }
    if (this.sessionKindFilter === "acp") {
      return t("tree.sessionKindFilter.emptyAcp");
    }
    if (this.sessionKindFilter === "cli") {
      return t("tree.sessionKindFilter.emptyCli");
    }
    return undefined;
  }

  private filteredMemorySessions(includeArchived = false): AgentSession[] {
    const base = includeArchived
      ? this.sessions.filter((session) => Boolean(session.panelArchived))
      : this.sessions.filter((session) => !session.panelArchived);
    const kindFiltered =
      this.sessionKindFilter === "acp"
        ? base.filter((session) => session.provider === "chat")
        : this.sessionKindFilter === "cli"
          ? base.filter((session) => session.provider !== "chat")
          : base;
    if (!this.projectFilter) {
      return kindFiltered;
    }
    const filter = this.projectFilter;
    return kindFiltered.filter((session) => matchesProjectScope(session.projectPath, filter));
  }

  setData(sessions: AgentSession[], warnings: string[]): void {
    this.catalogConfig = undefined;
    this.sessions = sessions;
    this.warnings = warnings;
    this.recentVisibleCount = recentInitialLimit;
    this.projectsVisibleCount = projectsInitialLimit;
    this.archivedVisibleCount = archivedInitialLimit;
    this.projectSessionVisibleCounts.clear();
    this.cachedProjectSessions.clear();
    this.cachedArchivedProjectSessions.clear();
    this.cachedArchivedStandaloneSessions = [];
    this.queryDedupCache.clear();
    this.invalidateSessionsCache();
    this.onDidChangeTreeDataEmitter.fire();
  }
  setFavoriteProjects(projectPaths: string[]): void {
    this.favoriteProjects = projectPaths;
    this.queryDedupCache.clear();
    this.favoriteDirectoryScanCache.clear();
    this.onDidChangeTreeDataEmitter.fire();
  }

  setNestProjectsByDirectory(enabled: boolean): void {
    if (this.nestProjectsByDirectory === enabled) {
      return;
    }
    this.nestProjectsByDirectory = enabled;
    this.favoriteDirectoryScanCache.clear();
    this.onDidChangeTreeDataEmitter.fire();
  }

  getFavoriteProjects(): string[] {
    return this.favoriteProjects;
  }

  private getFavoriteChildDirectories(favoritePath: string): Promise<string[]> {
    const normalized = normalizeComparePath(favoritePath);
    const cached = this.favoriteDirectoryScanCache.get(normalized);
    if (cached) {
      return Promise.resolve(cached);
    }
    return readFavoriteChildDirectories(favoritePath).then((childPaths) => {
      this.favoriteDirectoryScanCache.set(normalized, childPaths);
      return childPaths;
    });
  }

  setSectionOrder(order: SectionKind[]): void {
    this.sectionOrder = order;
    this.onDidChangeTreeDataEmitter.fire();
  }

  getSectionOrder(): SectionKind[] {
    return this.sectionOrder;
  }

  getSessionFromNode(node: unknown): AgentSession | undefined {
    if (isSessionNode(node)) {
      return node.session;
    }
    return undefined;
  }

  getProjectFromNode(node: unknown): string | undefined {
    if (isProjectNode(node)) {
      return node.projectPath;
    }
    if (isSessionNode(node)) {
      return node.session.projectPath;
    }
    return undefined;
  }

  getProjectSessionsFromNode(node: unknown): AgentSession[] {
    if (isProjectNode(node)) {
      if (node.sessions.length > 0) {
        return node.sessions;
      }
      const key = node.groupKey ?? projectTreeItemId(node.projectPath);
      return (node.archived ? this.cachedArchivedProjectSessions.get(key) : this.cachedProjectSessions.get(key)) ?? [];
    }
    if (isSessionNode(node)) {
      return [node.session];
    }
    return [];
  }

  async loadProjectSessionsFromNode(node: unknown, limit = 100): Promise<AgentSession[]> {
    if (isSessionNode(node)) {
      return [node.session];
    }
    if (!isProjectNode(node)) {
      return [];
    }
    if (!this.catalogConfig) {
      return node.sessions;
    }
    const page = node.archived
      ? await queryArchivedProjectSessionsPage(this.catalogConfig.dbPath, {
          projectPath: node.projectPath,
          projectId: node.projectId,
          candidatePaths: node.candidatePaths,
          sortMode: this.projectSessionSortMode(node.projectPath),
          limit,
          offset: 0,
          outputLanguage: this.catalogConfig.outputLanguage
        })
      : await queryProjectSessionsPage(this.catalogConfig.dbPath, {
          projectPath: node.projectPath,
          projectId: node.projectId,
          candidatePaths: node.candidatePaths,
          sortMode: this.projectSessionSortMode(node.projectPath),
          limit,
          offset: 0,
          outputLanguage: this.catalogConfig.outputLanguage
        });
    return page.sessions.map((s) => this.applySummaryOverride(s));
  }
  getSessionDisplayDetails(session: AgentSession): {
    label: string;
    description: string;
    tooltip: string;
    gtdStatusLabel?: string;
    hasNote: boolean;
    runtimeStatus?: SessionRuntimeStatus;
  } {
    // Resolve runtime status once; buildSessionTreeItem reuses it via the options hook
    // instead of running the (Herdr socket-backed) resolver twice per session.
    const runtimeStatus = this.runtimeStatusResolver(session);
    const item = buildSessionTreeItem(session, {
      ...this.getSessionTreeItemOptions(false),
      runtimeStatusResolver: () => runtimeStatus
    });
    const tooltipText =
      typeof item.tooltip === "string"
        ? item.tooltip
        : item.tooltip instanceof vscode.MarkdownString
          ? item.tooltip.value
          : "";
    return {
      label: typeof item.label === "string" ? item.label : session.title,
      description: typeof item.description === "string" ? item.description : "",
      tooltip: tooltipText,
      gtdStatusLabel: this.gtdStatusResolver(session),
      hasNote: this.hasSessionNoteResolver(session),
      runtimeStatus
    };
  }

  getProjectTooltipText(projectPath: string): string {
    return buildProjectTooltip(
      projectPath,
      this.projectAliasResolver(projectPath),
      this.hasProjectNoteResolver(projectPath)
    );
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    switch (element.kind) {
      case "recentRoot":
        return rootItem(t("tree.recentSessions"), "clock", element.kind);
      case "currentProjectRoot":
        return rootItem(t("tree.currentProjects"), "folder-opened", element.kind);
      case "favoritesRoot":
        return rootItem(t("tree.favoriteProjects"), "star-full", element.kind);
      case "projectsRoot":
        return rootItem(t("tree.projects"), "folder-library", element.kind);
      case "archivedRoot":
        return rootItem(t("tree.archived"), "archive", element.kind, undefined, vscode.TreeItemCollapsibleState.Collapsed);
      case "warning": {
        const item = new vscode.TreeItem(element.message, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon("warning");
        return item;
      }
      case "empty": {
        const item = new vscode.TreeItem(
          element.message ?? t("tree.noSessionsFound"),
          vscode.TreeItemCollapsibleState.None
        );
        const description = element.message ? element.description : t("tree.noSessionsFoundDescription");
        if (description) {
          item.description = description;
        }
        item.iconPath = new vscode.ThemeIcon(element.message ? "filter" : "info");
        return item;
      }
      case "project": {
        const alias = this.projectAliasResolver(element.projectPath);
        const collapsibleState =
          element.childProjects && element.childProjects.length > 0
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.Collapsed;
        const item = new vscode.TreeItem(
          this.getProjectDisplayName(element.projectPath),
          collapsibleState
        );
        const count = element.sessionCount ?? element.sessions.length;
        item.description = `${count}`;
        item.tooltip = buildProjectTooltip(element.projectPath, alias, this.hasProjectNoteResolver(element.projectPath));
        const isCurrent = Boolean(element.groupKey?.startsWith("current:"));
        const isFavorite = Boolean(element.groupKey?.startsWith("favorite:"));
        item.id = element.archived
          ? `agentResume.project.archived:${element.projectId ?? projectTreeItemId(element.projectPath)}`
          : isCurrent
            ? `agentResume.project.current:${element.projectId ?? projectTreeItemId(element.projectPath)}`
            : isFavorite
              ? `agentResume.project.favorite:${element.projectId ?? projectTreeItemId(element.projectPath)}`
              : projectTreeItemId(element.projectPath);
        item.iconPath = new vscode.ThemeIcon(
          element.archived ? "archive" : element.favorited ? "star-full" : "folder"
        );
        item.contextValue = element.archived
          ? "agentResume.project.archived"
          : element.favorited
            ? "agentResume.project.favorited"
            : "agentResume.project";
        return item;
      }
      case "session":
        return buildSessionTreeItem(element.session, this.getSessionTreeItemOptions(element.showProjectName));
      case "showMoreRecent":
        return showMoreItem(element.remaining, "agentResume.showMoreRecent");
      case "showMoreProjects":
        return showMoreItem(element.remaining, "agentResume.showMoreProjects");
      case "showMoreProjectSessions":
        return showMoreItem(element.remaining, "agentResume.showMoreProjectSessions", [element.projectKey]);
      case "showMoreArchived":
        return showMoreItem(element.remaining, "agentResume.showMoreArchived");
    }
  }

  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    if (!element) {
      const roots: TreeNode[] = [];
      if (this.warnings.length) {
        roots.push(...this.warnings.map((message) => ({ kind: "warning" as const, message })));
      }
      const visibleSections =
        this.workspaceRoots.length > 0
          ? this.sectionOrder
          : this.sectionOrder.filter((kind) => kind !== "currentProjectRoot");
      roots.push(...visibleSections.map((kind) => ({ kind })));
      return roots;
    }

    if (this.catalogConfig) {
      return this.getCatalogChildren(element);
    }

    const memorySessions = this.filteredMemorySessions();
    const memoryFavorites = this.projectFilter
      ? this.favoriteProjects.filter((favoritePath) => matchesProjectScope(favoritePath, this.projectFilter!))
      : this.favoriteProjects;

    if (element.kind === "recentRoot") {
      if (memorySessions.length === 0) {
        const emptyMsg = this.emptyFilterMessage();
        if (emptyMsg) {
          return [{ kind: "empty", message: emptyMsg }];
        }
      }
      const visibleSessions: TreeNode[] = memorySessions
        .slice(0, this.recentVisibleCount)
        .map((session) => ({
          kind: "session" as const,
          session: this.applySummaryOverride(session),
          showProjectName: true
        } satisfies SessionNode));
      const remaining = Math.max(0, memorySessions.length - visibleSessions.length);
      if (remaining > 0) {
        visibleSessions.push({ kind: "showMoreRecent", remaining });
      }
      return visibleSessions;
    }

    if (element.kind === "currentProjectRoot") {
      const allActive = this.sessions.filter((session) => !session.panelArchived);
      const filteredGroups = buildProjectList(memorySessions, this.favoriteProjects);
      const groups =
        this.sessionKindFilter === "all"
          ? filteredGroups
          : mergeCurrentProjectGroups(
              buildProjectList(allActive, this.favoriteProjects),
              filteredGroups,
              (group) => ({ ...group, sessions: [] })
            );
      return collectCurrentProjectNodes(
        this.workspaceRoots,
        groups,
        this.favoriteProjects,
        (group, scope) =>
          matchesProjectScope(group.projectPath, scope) ||
          group.sessions.some((s) => matchesProjectScope(s.projectPath, scope)),
        (group) => ({
          kind: "project",
          projectPath: group.projectPath,
          groupKey: `current:${projectTreeItemId(group.projectPath)}`,
          sessions: group.sessions,
          favorited: group.favorited
        }),
        this.nestProjectsByDirectory
      );
    }

    if (element.kind === "favoritesRoot") {
      return await buildFavoriteProjectNodes(
        memoryFavorites,
        memorySessions,
        this.nestProjectsByDirectory
          ? (favoritePath) => this.getFavoriteChildDirectories(favoritePath)
          : undefined,
        this.nestProjectsByDirectory
      );
    }

    if (element.kind === "projectsRoot") {
      const allProjects = nestProjectNodesByPath(
        groupByProject(memorySessions, new Set(memoryFavorites)),
        this.nestProjectsByDirectory
      );
      const visibleProjects: TreeNode[] = allProjects.slice(0, this.projectsVisibleCount);
      const remaining = Math.max(0, allProjects.length - visibleProjects.length);
      if (remaining > 0) {
        visibleProjects.push({ kind: "showMoreProjects", remaining });
      }
      return visibleProjects;
    }

    if (element.kind === "archivedRoot") {
      const archivedSessions = this.filteredMemorySessions(true);
      if (archivedSessions.length === 0) {
        return [{
          kind: "empty",
          message: t("tree.noArchivedItems"),
          description: t("tree.noArchivedItemsDescription")
        }];
      }
      const visible: TreeNode[] = archivedSessions
        .slice(0, this.archivedVisibleCount)
        .map((session) => ({
          kind: "session" as const,
          session: this.applySummaryOverride(session),
          showProjectName: true
        }));
      const remaining = Math.max(0, archivedSessions.length - visible.length);
      if (remaining > 0) {
        visible.push({ kind: "showMoreArchived", remaining });
      }
      return visible;
    }

    if (element.kind === "project") {
      const key = element.groupKey ?? projectTreeItemId(element.projectPath);
      const limit = this.projectSessionVisibleCounts.get(key) ?? projectSessionsInitialLimit;
      const sorted = sortSessionsForProject(element.sessions, this.projectSessionSortMode(element.projectPath));
      const visible: TreeNode[] = [
        ...(element.childProjects ?? []),
        ...sorted
          .slice(0, limit)
          .map((session) => ({ kind: "session" as const, session: this.applySummaryOverride(session) }))
      ];
      const remaining = Math.max(0, sorted.length - Math.min(limit, sorted.length));
      if (remaining > 0) {
        visible.push({ kind: "showMoreProjectSessions", projectKey: key, remaining });
      }
      return visible;
    }

    return [];
  }

  /**
   * All active projects for the sidebar's name filter, before the Projects
   * section's visible-page cut. Favorites are included and flagged so a search
   * covers the whole list; archived projects stay in the Archived section.
   */
  async getProjectSearchPool(): Promise<ProjectNode[]> {
    if (this.catalogConfig) {
      const groups = await this.loadCatalogProjectGroups();
      this.cachedProjectGroups = groups;
      return groups.map((group) => ({
        kind: "project" as const,
        projectPath: group.projectPath,
        projectId: group.projectId,
        groupKey: group.groupKey,
        sessionCount: group.sessionCount,
        candidatePaths: group.candidatePaths,
        sessions: [],
        favorited: group.favorited
      }));
    }

    const memorySessions = this.filteredMemorySessions();
    const memoryFavorites = this.projectFilter
      ? this.favoriteProjects.filter((favoritePath) =>
          matchesProjectScope(favoritePath, this.projectFilter!)
        )
      : this.favoriteProjects;
    const byPath = new Map<string, ProjectNode>();
    for (const group of buildProjectList(memorySessions, memoryFavorites)) {
      byPath.set(normalizeComparePath(group.projectPath), {
        kind: "project",
        projectPath: group.projectPath,
        sessions: group.sessions,
        favorited: group.favorited
      });
    }
    for (const favoritePath of memoryFavorites) {
      const resolved = path.resolve(favoritePath);
      const norm = normalizeComparePath(resolved);
      if (byPath.has(norm)) {
        continue;
      }
      byPath.set(norm, {
        kind: "project",
        projectPath: resolved,
        groupKey: projectTreeItemId(resolved),
        sessionCount: 0,
        sessions: [],
        favorited: true
      });
    }
    return [...byPath.values()];
  }

  refresh(): void {
    this.queryDedupCache.clear();
    this.favoriteDirectoryScanCache.clear();
    this.invalidateSessionsCache();
    this.onDidChangeTreeDataEmitter.fire();
  }

  showMoreRecent(): void {
    const maxTotal = this.catalogConfig ? this.cachedRecentTotal : this.filteredMemorySessions().length;
    this.recentVisibleCount = Math.min(maxTotal, this.recentVisibleCount + recentLimitStep);
    this.onDidChangeTreeDataEmitter.fire();
  }

  showMoreProjects(): void {
    this.projectsVisibleCount += projectsLimitStep;
    this.onDidChangeTreeDataEmitter.fire();
  }

  showMoreProjectSessions(projectKey?: string): void {
    if (!projectKey) {
      return;
    }
    const current = this.projectSessionVisibleCounts.get(projectKey) ?? projectSessionsInitialLimit;
    this.projectSessionVisibleCounts.set(projectKey, current + projectSessionsLimitStep);
    this.onDidChangeTreeDataEmitter.fire();
  }

  showMoreArchived(): void {
    const maxTotal = this.catalogConfig
      ? this.cachedArchivedTotal
      : this.filteredMemorySessions(true).length;
    this.archivedVisibleCount = Math.min(maxTotal, this.archivedVisibleCount + archivedLimitStep);
    this.onDidChangeTreeDataEmitter.fire();
  }

  getArchivedSessions(): AgentSession[] {
    if (!this.catalogConfig) {
      return this.filteredMemorySessions(true);
    }
    const seen = new Map<string, AgentSession>();
    for (const s of this.cachedArchivedStandaloneSessions) {
      seen.set(`${s.provider}:${s.id}`, this.applySummaryOverride(s));
    }
    for (const list of this.cachedArchivedProjectSessions.values()) {
      for (const s of list) {
        seen.set(`${s.provider}:${s.id}`, this.applySummaryOverride(s));
      }
    }
    return [...seen.values()];
  }

  private sessionsCache: AgentSession[] | undefined;

  /**
   * One sidebar render walks several sections (recent/current/favorites/projects/archived),
   * and adjacent sections run identical SQL (project group summaries, archived projects).
   * Deduplicate identical queries within a single render pass; the short TTL keeps results
   * fresh without any explicit revision plumbing.
   */
  private static QUERY_DEDUP_TTL_MS = 250;
  private queryDedupCache = new Map<string, { at: number; value: Promise<unknown> }>();

  private dedupeQuery<T>(key: string, run: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this.queryDedupCache.get(key);
    if (hit && now - hit.at < SessionTreeProvider.QUERY_DEDUP_TTL_MS) {
      return hit.value as Promise<T>;
    }
    const value = run().catch((error) => {
      this.queryDedupCache.delete(key);
      throw error;
    });
    this.queryDedupCache.set(key, { at: now, value });
    return value;
  }

  getSessions(): AgentSession[] {
    // Called per lookup by the API layer and the status title resolver; memoize so repeated
    // calls within a render tick do not rebuild the dedup map over every cached page.
    if (this.sessionsCache) {
      return this.sessionsCache;
    }
    if (!this.catalogConfig) {
      this.sessionsCache = this.sessions;
      return this.sessionsCache;
    }
    const seen = new Map<string, AgentSession>();
    for (const s of this.cachedRecentSessions) {
      seen.set(`${s.provider}:${s.id}`, this.applySummaryOverride(s));
    }
    for (const list of this.cachedProjectSessions.values()) {
      for (const s of list) {
        seen.set(`${s.provider}:${s.id}`, this.applySummaryOverride(s));
      }
    }
    this.sessionsCache = [...seen.values()];
    return this.sessionsCache;
  }

  private invalidateSessionsCache(): void {
    this.sessionsCache = undefined;
  }

  updateSessionSummary(session: AgentSession, summary: string): void {
    this.invalidateSessionsCache();
    const trimmed = summary.trim();
    if (!trimmed) {
      return;
    }
    this.summaryOverrides.set(`${session.provider}:${session.id}`, trimmed);
    const index = this.sessions.findIndex(
      (entry) => entry.provider === session.provider && entry.id === session.id
    );
    if (index >= 0) {
      this.sessions[index] = { ...this.sessions[index], sessionSummary: trimmed };
    }
    this.onDidChangeTreeDataEmitter.fire();
  }

  private applySummaryOverride(session: AgentSession): AgentSession {
    const override = this.summaryOverrides.get(`${session.provider}:${session.id}`);
    return override ? { ...session, sessionSummary: override } : session;
  }

  /** All active project groups before any page cut; shared by both project roots. */
  private loadCatalogProjectGroups(): Promise<CatalogProjectGroupSummary[]> {
    const cfg = this.catalogConfig!;
    const scopeKey = JSON.stringify(this.projectFilter ?? null);
    return this.dedupeQuery(`groups:root:${scopeKey}:${this.sessionKindFilter}`, () =>
      queryProjectGroupSummaries(
        cfg.dbPath,
        this.favoriteProjects,
        this.projectFilter,
        this.sessionKindFilter
      )
    );
  }

  private async getCatalogChildren(element: TreeNode): Promise<TreeNode[]> {
    // Catalog pages refresh on every traversal; drop the memoized session list so
    // getSessions() never serves stale pages.
    this.invalidateSessionsCache();
    const cfg = this.catalogConfig!;
    if (element.kind === "recentRoot") {
      const page = await queryRecentSessionsPage(cfg.dbPath, {
        limit: this.recentVisibleCount,
        offset: 0,
        outputLanguage: cfg.outputLanguage,
        projectFilter: this.projectFilter,
        sessionKindFilter: this.sessionKindFilter
      });
      this.cachedRecentSessions = page.sessions;
      this.cachedRecentTotal = page.total;
      this.invalidateSessionsCache();
      if (page.sessions.length === 0) {
        const emptyMsg = this.emptyFilterMessage();
        if (emptyMsg) {
          return [{ kind: "empty", message: emptyMsg }];
        }
      }
      const visibleSessions: TreeNode[] = page.sessions.map((session) => ({
        kind: "session" as const,
        session: this.applySummaryOverride(session),
        showProjectName: true
      }));
      const remaining = Math.max(0, page.total - visibleSessions.length);
      if (remaining > 0) {
        visibleSessions.push({ kind: "showMoreRecent", remaining });
      }
      return visibleSessions;
    }

    if (element.kind === "currentProjectRoot") {
      const filteredGroups = await this.dedupeQuery(
        `groups:${this.sessionKindFilter}`,
        () =>
          queryProjectGroupSummaries(
            cfg.dbPath,
            this.favoriteProjects,
            undefined,
            this.sessionKindFilter
          )
      );
      const groups =
        this.sessionKindFilter === "all"
          ? filteredGroups
          : mergeCurrentProjectGroups(
              await this.dedupeQuery("groups:all", () =>
                queryProjectGroupSummaries(cfg.dbPath, this.favoriteProjects, undefined, "all")
              ),
              filteredGroups,
              (group) => ({ ...group, sessionCount: 0 })
            );
      return collectCurrentProjectNodes(
        this.workspaceRoots,
        groups,
        this.favoriteProjects,
        (group, scope) =>
          matchesProjectScope(group.projectPath, scope) ||
          group.candidatePaths.some((candidate) => matchesProjectScope(candidate, scope)),
        (group) => ({
          kind: "project",
          projectPath: group.projectPath,
          projectId: group.projectId,
          groupKey: `current:${group.groupKey}`,
          sessionCount: group.sessionCount,
          candidatePaths: group.candidatePaths,
          sessions: [],
          favorited: group.favorited
        }),
        this.nestProjectsByDirectory
      );
    }

    if (element.kind === "favoritesRoot" || element.kind === "projectsRoot") {
      const scopeKey = JSON.stringify(this.projectFilter ?? null);
      const [projectGroups, archivedProjects] = await Promise.all([
        this.loadCatalogProjectGroups(),
        element.kind === "favoritesRoot"
          ? this.dedupeQuery(`archproj:${scopeKey}:${this.sessionKindFilter}`, () =>
              queryArchivedProjects(cfg.dbPath, this.projectFilter, this.sessionKindFilter)
            )
          : Promise.resolve([])
      ]);
      this.cachedProjectGroups = projectGroups;
      if (element.kind === "favoritesRoot") {
        const scopedFavorites = this.projectFilter
          ? this.favoriteProjects.filter((favoritePath) => matchesProjectScope(favoritePath, this.projectFilter!))
          : this.favoriteProjects;
        const isArchivedFavorite = (favoritePath: string): boolean =>
          archivedProjects.some(
            (ap) =>
              isFavoriteProject([favoritePath], ap.projectPath) ||
              ap.candidatePaths.some((candidate) => isFavoriteProject([favoritePath], candidate))
          );
        return await collectFavoriteProjectNodes(
          scopedFavorites,
          this.cachedProjectGroups,
          (group, scope) =>
            matchesProjectScope(group.projectPath, scope) ||
            group.candidatePaths.some((candidate) => matchesProjectScope(candidate, scope)),
          (group, favoritePath) =>
            isFavoriteProject([favoritePath], group.projectPath) ||
            group.candidatePaths.some((candidate) => isFavoriteProject([favoritePath], candidate)),
          (group) => ({
            kind: "project" as const,
            projectPath: group.projectPath,
            projectId: group.projectId,
            groupKey: `favorite:${group.groupKey}`,
            sessionCount: group.sessionCount,
            candidatePaths: group.candidatePaths,
            sessions: [] as AgentSession[],
            favorited: group.favorited
          }),
          (favoritePath) => !isArchivedFavorite(favoritePath),
          this.nestProjectsByDirectory
            ? (favoritePath) => this.getFavoriteChildDirectories(favoritePath)
            : undefined,
          this.nestProjectsByDirectory
        );
      }

      const nonFavorites = this.cachedProjectGroups.filter((g) => !g.favorited);
      const allProjects = nestProjectNodesByPath(
        nonFavorites.map((g) => ({
          kind: "project" as const,
          projectPath: g.projectPath,
          projectId: g.projectId,
          groupKey: g.groupKey,
          sessionCount: g.sessionCount,
          candidatePaths: g.candidatePaths,
          sessions: [] as AgentSession[]
        })),
        this.nestProjectsByDirectory
      );
      const visible: TreeNode[] = allProjects.slice(0, this.projectsVisibleCount);
      const remaining = Math.max(0, allProjects.length - visible.length);
      if (remaining > 0) {
        visible.push({ kind: "showMoreProjects", remaining });
      }
      return visible;
    }

    if (element.kind === "archivedRoot") {
      const [archivedProjects, standalonePage] = await Promise.all([
        this.dedupeQuery(
          `archproj:${JSON.stringify(this.projectFilter ?? null)}:${this.sessionKindFilter}`,
          () => queryArchivedProjects(cfg.dbPath, this.projectFilter, this.sessionKindFilter)
        ),
        queryStandaloneArchivedSessionsPage(cfg.dbPath, {
          limit: this.archivedVisibleCount,
          offset: 0,
          outputLanguage: cfg.outputLanguage,
          projectFilter: this.projectFilter,
          sessionKindFilter: this.sessionKindFilter
        })
      ]);
      this.cachedArchivedStandaloneSessions = standalonePage.sessions;
      this.cachedArchivedTotal = standalonePage.total;

      if (archivedProjects.length === 0 && standalonePage.sessions.length === 0) {
        return [{
          kind: "empty",
          message: t("tree.noArchivedItems"),
          description: t("tree.noArchivedItemsDescription")
        }];
      }

      const nodes: TreeNode[] = [
        ...archivedProjects.map((ap) => ({
          kind: "project" as const,
          projectPath: ap.projectPath,
          projectId: ap.projectId,
          groupKey: `archived:${ap.groupKey}`,
          sessionCount: ap.sessionCount,
          candidatePaths: ap.candidatePaths,
          sessions: [] as AgentSession[],
          archived: true
        })),
        ...standalonePage.sessions.map((session) => ({
          kind: "session" as const,
          session: this.applySummaryOverride(session),
          showProjectName: true
        }))
      ];
      const remaining = Math.max(0, standalonePage.total - standalonePage.sessions.length);
      if (remaining > 0) {
        nodes.push({ kind: "showMoreArchived", remaining });
      }
      return nodes;
    }

    if (element.kind === "project") {
      const key = element.groupKey ?? projectTreeItemId(element.projectPath);
      const limit = this.projectSessionVisibleCounts.get(key) ?? projectSessionsInitialLimit;
      const page = element.archived
        ? await queryArchivedProjectSessionsPage(cfg.dbPath, {
            projectPath: element.projectPath,
            projectId: element.projectId,
            candidatePaths: element.candidatePaths,
            sortMode: this.projectSessionSortMode(element.projectPath),
            limit,
            offset: 0,
            outputLanguage: cfg.outputLanguage,
            sessionKindFilter: this.sessionKindFilter
          })
        : await queryProjectSessionsPage(cfg.dbPath, {
            projectPath: element.projectPath,
            projectId: element.projectId,
            candidatePaths: element.candidatePaths,
            sortMode: this.projectSessionSortMode(element.projectPath),
            limit,
            offset: 0,
            outputLanguage: cfg.outputLanguage,
            sessionKindFilter: this.sessionKindFilter
          });
      if (element.archived) {
        this.cachedArchivedProjectSessions.set(key, page.sessions);
      } else {
        this.cachedProjectSessions.set(key, page.sessions);
      }
      this.invalidateSessionsCache();
      const children: TreeNode[] = [
        ...(element.childProjects ?? []),
        ...page.sessions.map((session) => ({
          kind: "session" as const,
          session: this.applySummaryOverride(session)
        }))
      ];
      const remaining = Math.max(0, page.total - page.sessions.length);
      if (remaining > 0) {
        children.push({ kind: "showMoreProjectSessions", projectKey: key, remaining });
      }
      return children;
    }

    return [];
  }
}

function rootItem(
  label: string,
  icon: string,
  id: string,
  description?: string,
  collapsibleState: vscode.TreeItemCollapsibleState = vscode.TreeItemCollapsibleState.Expanded
): vscode.TreeItem {
  const item = new vscode.TreeItem(label, collapsibleState);
  item.id = id;
  item.description = description;
  item.iconPath = new vscode.ThemeIcon(icon);
  return item;
}

export function isSectionRoot(node: TreeNode): node is SectionRootNode {
  return (
    node.kind === "recentRoot" ||
    node.kind === "currentProjectRoot" ||
    node.kind === "favoritesRoot" ||
    node.kind === "projectsRoot" ||
    node.kind === "archivedRoot"
  );
}

export interface SessionTreeItemOptions {
  showProjectName?: boolean;
  projectDisplayName?: (projectPath: string) => string;
  gtdStatusResolver?: (session: AgentSession) => string | undefined;
  hasSessionNoteResolver?: (session: AgentSession) => boolean;
  runtimeStatusResolver?: (session: AgentSession) => SessionRuntimeStatus | undefined;
  extensionUri?: vscode.Uri;
}

export function buildSessionTreeItem(session: AgentSession, options: SessionTreeItemOptions = {}): vscode.TreeItem {
  const showProjectName = options.showProjectName ?? false;
  const projectDisplayName = options.projectDisplayName ?? basenameOrPath;
  const gtdStatus = options.gtdStatusResolver?.(session);
  const hasNote = options.hasSessionNoteResolver?.(session) ?? false;
  const runtimeStatus = options.runtimeStatusResolver?.(session);

  const item = new vscode.TreeItem(
    sessionLabel(session, showProjectName, projectDisplayName),
    vscode.TreeItemCollapsibleState.None
  );
  item.description = sessionDescription(session, hasNote, runtimeStatus);
  item.tooltip = buildSessionTooltip(session, gtdStatus, hasNote, runtimeStatus);
  item.iconPath = agentIconPath(options.extensionUri, session.provider, session.acpProvider);
  item.contextValue = session.panelArchived
    ? `agentResume.session.archived.${session.provider}`
    : `agentResume.session.${session.provider}`;
  item.command = {
    command: session.provider === "chat" ? "agentResume.openChatSession" : "agentResume.openSession",
    title: session.provider === "chat" ? t("tree.commandOpenAcpChat") : t("tree.commandResumeSession"),
    arguments: [{ kind: "session", session } satisfies SessionNode]
  };
  return item;
}

function sessionDescription(
  session: AgentSession,
  hasNote = false,
  runtimeStatus?: SessionRuntimeStatus
): string {
  const provider = providerLabel(session.provider);
  const time =
    session.provider === "chat" && session.acpProvider
      ? t("tree.descriptionAcp", session.acpProvider, relativeTime(session.updatedAt))
      : t("tree.descriptionProvider", provider, relativeTime(session.updatedAt));
  const parts: string[] = [];
  if (runtimeStatus) {
    parts.push(formatRuntimeStatusBadge(runtimeStatus));
  }
  parts.push(time);
  if (hasNote) {
    parts.push(t("tree.hasNote"));
  }
  return parts.join(" · ");
}

function showMoreItem(remaining: number, commandId: string, args?: unknown[]): vscode.TreeItem {
  const item = new vscode.TreeItem(t("tree.showMore"), vscode.TreeItemCollapsibleState.None);
  item.description = t("tree.showMoreDescription", remaining);
  item.tooltip = t("tree.showMoreTooltip");
  item.iconPath = new vscode.ThemeIcon("add");
  item.command = {
    command: commandId,
    title: t("tree.showMoreCommandTitle"),
    ...(args ? { arguments: args } : {})
  };
  return item;
}

function sessionLabel(
  session: AgentSession,
  showProjectName: boolean,
  projectDisplayName: (projectPath: string) => string = basenameOrPath
): string {
  const title = formatTitleWithMessageCount(session);
  if (!showProjectName) {
    return title;
  }

  return `${projectDisplayName(session.projectPath)} · ${title}`;
}

function buildProjectTooltip(projectPath: string, alias?: string, hasNote = false): string {
  const trimmed = alias?.trim();
  const lines = [
    trimmed ? t("tree.tooltipProjectAlias", trimmed) : undefined,
    hasNote ? t("tree.tooltipHasNote") : undefined,
    projectPath
  ].filter(Boolean);

  return lines.join("\n");
}

function buildSessionTooltip(
  session: AgentSession,
  gtdStatus?: string,
  hasNote = false,
  runtimeStatus?: SessionRuntimeStatus
): string | vscode.MarkdownString {
  const lines = [
    formatTitleWithMessageCount(session),
    t("tree.tooltipProvider", providerLabel(session.provider)),
    session.acpProvider ? t("tree.tooltipAcpAgent", session.acpProvider) : undefined,
    runtimeStatus ? formatRuntimeStatusTooltip(runtimeStatus) : undefined,
    gtdStatus ? t("tree.tooltipGtdStatus", gtdStatus) : undefined,
    hasNote ? t("tree.tooltipHasNote") : undefined,
    t("tree.tooltipProject", session.projectPath),
    session.model ? t("tree.tooltipModel", session.model) : undefined,
    session.branch ? t("tree.tooltipBranch", session.branch) : undefined,
    session.source ? t("tree.tooltipSource", session.source) : undefined,
    t("tree.tooltipSessionId", session.id)
  ].filter(Boolean);

  if (session.sessionSummary) {
    const tooltip = new vscode.MarkdownString();
    tooltip.isTrusted = true;
    tooltip.supportHtml = false;
    tooltip.appendMarkdown(lines.join("  \n"));
    tooltip.appendMarkdown(`\n\n---\n\n**${t("tree.tooltipSummaryHeading")}**\n\n`);
    tooltip.appendText(session.sessionSummary);
    return tooltip;
  }

  return lines.join("\n");
}

function formatTitleWithMessageCount(session: AgentSession): string {
  const title = session.title;
  if (
    session.provider === "grok" &&
    session.messageCount != null &&
    session.messageCount > MESSAGE_COUNT_THRESHOLD
  ) {
    return `${title}(${t("tree.subtitleMessageCount", session.messageCount)})`;
  }
  return title;
}

function buildProjectChildren(projectSessions: AgentSession[], sortMode: ProjectSessionSortMode): TreeNode[] {
  return sortSessionsForProject(projectSessions, sortMode).map((session) => ({ kind: "session" as const, session }));
}

interface ProjectGroup {
  projectPath: string;
  sessions: AgentSession[];
  favorited?: boolean;
}

export function buildProjectList(sessions: AgentSession[], favoriteProjects: string[] = []): ProjectGroup[] {
  // One folder can yield several logical groups (same projectPath, different projectId). Merge by
  // display path: the tree renders one node per folder and keys its item id by that path, so two
  // nodes for one folder collide ("Element with id agentResume.project:<path> is already registered").
  const byPath = new Map<string, AgentSession[]>();
  for (const projectSessions of groupSessionsByProject(sessions).values()) {
    const projectPath = pickProjectDisplayPath(projectSessions);
    const bucket = byPath.get(projectPath);
    if (bucket) {
      bucket.push(...projectSessions);
    } else {
      byPath.set(projectPath, [...projectSessions]);
    }
  }

  return [...byPath.entries()]
    .map(([projectPath, projectSessions]) => ({
      projectPath,
      sessions: projectSessions.sort((a, b) => b.updatedAt - a.updatedAt),
      favorited: isFavoriteAmong(favoriteProjects, projectPath, projectSessions)
    }))
    .sort((a, b) => latest(b.sessions) - latest(a.sessions) || a.projectPath.localeCompare(b.projectPath));
}

function isFavoriteAmong(
  favoriteProjects: string[],
  projectPath: string,
  sessions: AgentSession[]
): boolean {
  if (isFavoriteProject(favoriteProjects, projectPath)) {
    return true;
  }
  return sessions.some((session) => isFavoriteProject(favoriteProjects, session.projectPath));
}

/** Group by logical project (projectId / portable_key), not raw absolute path only. */
function groupSessionsByProject(sessions: AgentSession[]): Map<string, AgentSession[]> {
  const byGroup = new Map<string, AgentSession[]>();
  for (const session of sessions) {
    const key = projectGroupKey(session);
    const bucket = byGroup.get(key) ?? [];
    bucket.push(session);
    byGroup.set(key, bucket);
  }
  return byGroup;
}

const CASE_INSENSITIVE_PATH = process.platform === "win32" || process.platform === "darwin";

function normalizeComparePath(dir: string): string {
  const resolved = path.resolve(dir);
  const fsRoot = path.parse(resolved).root;
  const trimmed = resolved !== fsRoot && resolved.endsWith(path.sep) ? resolved.slice(0, -1) : resolved;
  return CASE_INSENSITIVE_PATH ? trimmed.toLowerCase() : trimmed;
}

function isStrictAncestorPath(ancestorPath: string, descendantPath: string): boolean {
  const normAncestor = normalizeComparePath(ancestorPath);
  const normDescendant = normalizeComparePath(descendantPath);
  if (normAncestor === normDescendant) {
    return false;
  }
  const prefix = normAncestor.endsWith(path.sep) ? normAncestor : `${normAncestor}${path.sep}`;
  return normDescendant.startsWith(prefix);
}

function nestProjectNodesByPath(nodes: ProjectNode[], enabled = true): ProjectNode[] {
  if (!enabled) {
    for (const node of nodes) {
      node.childProjects = [];
    }
    return nodes;
  }
  if (nodes.length <= 1) {
    return nodes;
  }
  const byNormPath = new Map<string, ProjectNode>();
  for (const node of nodes) {
    node.childProjects = [];
    byNormPath.set(normalizeComparePath(node.projectPath), node);
  }
  const roots: ProjectNode[] = [];
  for (const node of nodes) {
    let nearestParent: ProjectNode | undefined;
    let bestLen = -1;
    for (const candidate of nodes) {
      if (candidate === node) {
        continue;
      }
      if (isStrictAncestorPath(candidate.projectPath, node.projectPath)) {
        const len = normalizeComparePath(candidate.projectPath).length;
        if (len > bestLen) {
          bestLen = len;
          nearestParent = candidate;
        }
      }
    }
    if (nearestParent) {
      nearestParent.childProjects!.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

function mergeCurrentProjectGroups<T extends { projectPath: string }>(
  allGroups: T[],
  filteredGroups: T[],
  withZeroCount: (group: T) => T
): T[] {
  const seen = new Set(filteredGroups.map((group) => normalizeComparePath(group.projectPath)));
  const zeroGroups = allGroups
    .filter((group) => !seen.has(normalizeComparePath(group.projectPath)))
    .map(withZeroCount);
  return [...filteredGroups, ...zeroGroups];
}

function collectCurrentProjectNodes<T extends { projectPath: string }>(
  workspaceRoots: string[],
  groups: T[],
  favoritePaths: string[],
  matches: (group: T, scope: ProjectFilterScope) => boolean,
  toNode: (group: T) => ProjectNode,
  nestProjects = true
): ProjectNode[] {
  if (!workspaceRoots.length) {
    return [];
  }
  const collected: ProjectNode[] = [];
  const seenPaths = new Set<string>();
  for (const rawRoot of workspaceRoots) {
    const scope = buildProjectFilterScope([rawRoot]);
    const matched = groups.filter((group) => matches(group, scope));
    const resolvedRoot = path.resolve(rawRoot);
    const normRoot = normalizeComparePath(resolvedRoot);
    if (matched.length > 0) {
      const hasExactRoot = matched.some((group) => normalizeComparePath(group.projectPath) === normRoot);
      if (!hasExactRoot && matched.length > 1 && !seenPaths.has(normRoot)) {
        seenPaths.add(normRoot);
        collected.push({
          kind: "project",
          projectPath: resolvedRoot,
          groupKey: `current:${projectTreeItemId(resolvedRoot)}`,
          sessionCount: 0,
          sessions: [],
          favorited: isFavoriteProject(favoritePaths, resolvedRoot)
        });
      }
      for (const group of matched) {
        const norm = normalizeComparePath(group.projectPath);
        if (seenPaths.has(norm)) {
          continue;
        }
        seenPaths.add(norm);
        collected.push(toNode(group));
      }
    } else if (!seenPaths.has(normRoot)) {
      seenPaths.add(normRoot);
      collected.push({
        kind: "project",
        projectPath: resolvedRoot,
        groupKey: `current:${projectTreeItemId(resolvedRoot)}`,
        sessionCount: 0,
        sessions: [],
        favorited: isFavoriteProject(favoritePaths, resolvedRoot)
      });
    }
  }
  return nestProjectNodesByPath(collected, nestProjects);
}

const IGNORED_FAVORITE_CHILD_DIRS: Record<string, true> = { node_modules: true };

async function readFavoriteChildDirectories(favoritePath: string): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(favoritePath, { withFileTypes: true });
  } catch {
    return [];
  }
  const childPaths: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (entry.name.startsWith(".") || IGNORED_FAVORITE_CHILD_DIRS[entry.name]) {
      continue;
    }
    childPaths.push(path.join(favoritePath, entry.name));
  }
  return childPaths.sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
}

async function collectFavoriteProjectNodes<T extends { projectPath: string }>(
  favoritePaths: string[],
  groups: T[],
  matches: (group: T, scope: ProjectFilterScope) => boolean,
  isExactFavorite: (group: T, favoritePath: string) => boolean,
  toNode: (group: T) => ProjectNode,
  shouldIncludeEmptyFavorite?: (favoritePath: string) => boolean,
  getChildDirectories?: (favoritePath: string) => Promise<string[]>,
  nestProjects = true
): Promise<ProjectNode[]> {
  const collected: ProjectNode[] = [];
  const seenPaths = new Set<string>();
  for (const rawFavoritePath of favoritePaths) {
    const favoritePath = path.resolve(rawFavoritePath);
    const normFavorite = normalizeComparePath(favoritePath);
    if (seenPaths.has(normFavorite)) {
      continue;
    }
    const scope = buildProjectFilterScope([favoritePath]);
    const matched = groups.filter((group) => matches(group, scope));
    const hasExactFavorite = matched.some((group) => isExactFavorite(group, favoritePath));
    const descendantMatchedCount = matched.filter(
      (group) => normalizeComparePath(group.projectPath) !== normFavorite
    ).length;
    const includeEmptyFavorite =
      !shouldIncludeEmptyFavorite || shouldIncludeEmptyFavorite(favoritePath);
    if (!hasExactFavorite && includeEmptyFavorite) {
      seenPaths.add(normFavorite);
      collected.push({
        kind: "project",
        projectPath: favoritePath,
        groupKey: `favorite:${projectTreeItemId(favoritePath)}`,
        sessionCount: 0,
        sessions: [],
        favorited: true
      });
    }
    for (const group of matched) {
      const norm = normalizeComparePath(group.projectPath);
      if (seenPaths.has(norm)) {
        continue;
      }
      seenPaths.add(norm);
      collected.push(toNode(group));
    }
    const hasProjectMarker = descendantMatchedCount === 0 && fs.existsSync(path.join(favoritePath, ".git"));
    if (
      includeEmptyFavorite &&
      getChildDirectories &&
      !hasProjectMarker &&
      (!hasExactFavorite || descendantMatchedCount > 0)
    ) {
      const childPaths = await getChildDirectories(favoritePath);
      for (const childPath of childPaths) {
        if (shouldIncludeEmptyFavorite && !shouldIncludeEmptyFavorite(childPath)) {
          continue;
        }
        const normChild = normalizeComparePath(childPath);
        if (seenPaths.has(normChild)) {
          continue;
        }
        seenPaths.add(normChild);
        collected.push({
          kind: "project",
          projectPath: childPath,
          groupKey: `favorite:${projectTreeItemId(childPath)}`,
          sessionCount: 0,
          sessions: [],
          favorited: isFavoriteProject(favoritePaths, childPath)
        });
      }
    }
  }
  return nestProjectNodesByPath(collected, nestProjects);
}

async function buildFavoriteProjectNodes(
  favoritePaths: string[],
  sessions: AgentSession[],
  getChildDirectories?: (favoritePath: string) => Promise<string[]>,
  nestProjects = true
): Promise<ProjectNode[]> {
  const groups = buildProjectList(sessions, favoritePaths);
  return await collectFavoriteProjectNodes(
    favoritePaths,
    groups,
    (group, scope) =>
      matchesProjectScope(group.projectPath, scope) ||
      group.sessions.some((session) => matchesProjectScope(session.projectPath, scope)),
    (group, favoritePath) => isFavoriteAmong([favoritePath], group.projectPath, group.sessions),
    (group) => ({
      kind: "project" as const,
      projectPath: group.projectPath,
      groupKey: `favorite:${projectTreeItemId(group.projectPath)}`,
      sessions: group.sessions,
      favorited: group.favorited
    }),
    undefined,
    getChildDirectories,
    nestProjects
  );
}

function groupByProject(sessions: AgentSession[], excludeFavoritePaths = new Set<string>()): ProjectNode[] {
  const favorites = [...excludeFavoritePaths];
  return buildProjectList(sessions, favorites)
    .filter((group) => !group.favorited)
    .map((group) => ({
      kind: "project" as const,
      projectPath: group.projectPath,
      sessions: group.sessions
    }));
}

function latest(sessions: AgentSession[]): number {
  return sessions[0]?.updatedAt ?? 0;
}

export function providerLabel(provider: AgentSession["provider"]): string {
  if (provider === "chat") {
    return "chat";
  }
  if (provider === "codex") {
    return "codex";
  }
  if (provider === "agy") {
    return "agy";
  }
  if (provider === "grok") {
    return "grok";
  }
  if (provider === "opencode") {
    return "opencode";
  }
  if (provider === "pi") {
    return "pi";
  }
  if (provider === "prime") {
    return "prime";
  }
  if (provider === "omp") {
    return "omp";
  }
  if (provider === "cursor") {
    return "cursor cli";
  }
  if (provider === "cursor-ide") {
    return "cursor ide";
  }
  if (provider === "alma") {
    return "alma";
  }
  return "claude";
}

interface SearchSessionItem {
  provider: AgentSession["provider"];
  id: string;
  title: string;
  projectPath: string;
  projectName: string;
  branch?: string;
  updatedAtLabel: string;
  summary?: string;
  gtdStatus?: GtdStatus;
  gtdStatusLabel?: string;
}

export function enrichSessionsWithTreeSummaries(
  sessions: AgentSession[],
  treeSessions: AgentSession[]
): AgentSession[] {
  const treeSummaries = new Map<string, string>();
  for (const session of treeSessions) {
    const summary = session.sessionSummary?.trim();
    if (summary) {
      treeSummaries.set(`${session.provider}:${session.id}`, summary);
    }
  }

  return sessions.map((session) => {
    const key = `${session.provider}:${session.id}`;
    if (session.sessionSummary?.trim() || !treeSummaries.has(key)) {
      return session;
    }

    return { ...session, sessionSummary: treeSummaries.get(key) };
  });
}

function getSessionSummaryText(session: AgentSession): string | undefined {
  const summary = session.sessionSummary?.trim();
  return summary || undefined;
}

export function buildSessionSubtitle(session: AgentSession): string {
  if (session.sessionSummary?.trim()) {
    return session.sessionSummary.trim();
  }

  const parts: string[] = [];
  if (session.branch) {
    parts.push(session.branch);
  }
  if (session.model) {
    parts.push(session.model);
  }
  if (session.messageCount != null) {
    parts.push(t("tree.subtitleMessageCount", session.messageCount));
  }
  if (parts.length) {
    return parts.join(" · ");
  }

  return compactPath(session.projectPath);
}

function serializeSessionForSearch(
  session: AgentSession,
  projectDisplayName?: string
): SearchSessionItem {
  return {
    provider: session.provider,
    id: session.id,
    title: formatTitleWithMessageCount(session),
    projectPath: session.projectPath,
    projectName: projectDisplayName ?? basenameOrPath(session.projectPath),
    branch: session.branch,
    updatedAtLabel: relativeTime(session.updatedAt)
  };
}

export function enrichSearchSessionItem(session: AgentSession, tree: SessionTreeProvider): SearchSessionItem {
  const item = serializeSessionForSearch(session, tree.getProjectDisplayName(session.projectPath));
  const summary = getSessionSummaryText(session);
  const gtdStatus = tree.getSessionGtdStatus(session);
  const gtdStatusLabel = tree.getSessionGtdStatusLabel(session);

  return {
    ...item,
    ...(summary ? { summary } : {}),
    ...(gtdStatus && gtdStatusLabel ? { gtdStatus, gtdStatusLabel } : {})
  };
}

export function sessionQuickPickLabel(
  session: AgentSession,
  options?: { omitProjectPath?: boolean; extensionUri?: vscode.Uri }
): vscode.QuickPickItem & { session: AgentSession } {
  const linkSuffix = session.provider === "chat" && session.acpProvider ? ` · acp/${session.acpProvider}` : "";
  const detail = options?.omitProjectPath
    ? session.branch || undefined
    : `${compactPath(session.projectPath)}${session.branch ? ` · ${session.branch}` : ""}`;
  const title = formatTitleWithMessageCount(session);

  return {
    label: options?.extensionUri ? title : `$(${fallbackProviderCodicon(session.provider)}) ${title}`,
    ...(options?.extensionUri
      ? { iconPath: agentIconPath(options.extensionUri, session.provider, session.acpProvider) }
      : {}),
    description: `${providerLabel(session.provider)}${linkSuffix}`,
    detail,
    session
  };
}

export function projectUri(projectPath: string): vscode.Uri {
  return vscode.Uri.file(path.resolve(projectPath));
}

function isSessionNode(node: unknown): node is SessionNode {
  return Boolean(node && typeof node === "object" && "kind" in node && node.kind === "session");
}

function isProjectNode(node: unknown): node is ProjectNode {
  return Boolean(node && typeof node === "object" && "kind" in node && node.kind === "project");
}
