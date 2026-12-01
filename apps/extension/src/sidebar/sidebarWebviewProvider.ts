import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { AcpChatTreeNode, AcpChatTreeProvider } from "../acp/acpChatTree";
import { getAcpRecord } from "../acp/store";
import { panelHomeFromConfig } from "../acp/config";
import { AcpSessionRecord } from "../acp/types";
import { GTD_STATUSES, GtdStatus } from "../catalog/gtd";
import { NoteRecord } from "../catalog/notes";
import { resolveSessionById } from "../catalog/resolve";
import { CurrentProjectFilterController } from "../filter/currentProjectFilter";
import { GtdTreeNode, GtdTreeProvider, gtdStatusLabel } from "../gtd/gtdTree";
import { ACP_HANDOFF_TARGETS, CLI_HANDOFF_TARGETS, getHandoffTargetLabel } from "../handoff/targets";
import { HerdrSessionMatch } from "../herdr/types";
import { AgentSession, basenameOrPath } from "../history";
import { t } from "../i18n";
import { buildWebviewAgentIconMap } from "../icons/agentIcons";
import {
  getProjectMenuActionLabels,
  loadItemOrder,
  loadMainActions,
  ProjectMenuAction
} from "../menu/projectContextMenu";
import {
  getSessionMenuActionLabels,
  loadMainSessionActions,
  loadSessionItemOrder,
  SessionMenuAction
} from "../menu/sessionContextMenu";
import { getMcpStatusSummary } from "../mcp/configureMcpCommand";
import { NotesStore } from "../notes/notesStore";
import { NotesTreeNode, NotesTreeProvider } from "../notes/notesTree";
import { isCodexIdePanelResumeAvailable } from "../terminal/codexIdePanel";
import { getHerdrSessionTracker } from "../terminal/herdrTerminal";
import {
  getProjectSessionSortMode,
  ProjectSessionSortMode,
  projectTreeItemId
} from "../tree/projectSessionSort";
import { saveSectionOrder, SectionKind } from "../tree/sectionOrder";
import { ProjectNode, SessionNode, SessionTreeProvider } from "../tree/sessionTree";
import { relativeTime } from "../util/relativeTime";
import { getSidebarPanelUiStrings } from "../webview/uiStrings";

export type SidebarTabId = "sessions" | "acp" | "gtd" | "notes";

const ACTIVE_TAB_STORAGE_KEY = "agentResume.sidebar.activeTab";
const EXPANDED_PROJECTS_KEY = "agentResume.sidebar.expandedProjects";
const EXPANDED_GTD_KEY = "agentResume.sidebar.expandedGtd";
const MCP_PROMO_DISMISSED_KEY = "agentResume.sidebar.mcpPromoDismissed";
const WEBVIEW_ASSET_VERSION = "8";

const HANDOFF_SOURCE_PROVIDERS = new Set([
  "codex",
  "claude",
  "agy",
  "grok",
  "opencode",
  "pi",
  "prime",
  "omp",
  "alma"
]);

export interface SidebarDeps {
  context: vscode.ExtensionContext;
  tree: SessionTreeProvider;
  acpTree: AcpChatTreeProvider;
  gtdTree: GtdTreeProvider;
  notesTree: NotesTreeProvider;
  notesStore: NotesStore;
  currentProjectFilter: CurrentProjectFilterController;
  onRefreshSessions: () => Promise<void>;
  onRefreshAcpChats: () => Promise<void>;
  onRefreshNotes: () => Promise<void>;
  onOpenSettingsToProjectMenu: () => Promise<void>;
  onOpenSettingsToSessionMenu: () => Promise<void>;
  onOpenSettingsToMcp: () => Promise<void>;
}

interface SidebarSessionDto {
  provider: AgentSession["provider"];
  acpProvider?: string;
  id: string;
  projectPath: string;
  label: string;
  description: string;
  tooltip: string;
  gtdStatusLabel?: string;
  hasNote: boolean;
  herdrKind?: "live" | "working" | "needsYou" | "done" | "idle" | "recorded" | "unlinked";
  canHandoff: boolean;
  panelArchived?: boolean;
}

interface SidebarProjectDto {
  key: string;
  projectPath: string;
  displayName: string;
  sessionCount: number;
  favorited: boolean;
  archived?: boolean;
  hasNote: boolean;
  tooltip: string;
  sortMode: ProjectSessionSortMode;
  expanded: boolean;
  sessions: SidebarSessionDto[];
  remaining: number;
}

interface SidebarAcpItemDto {
  id: string;
  provider: string;
  title: string;
  projectPath: string;
  projectName: string;
  description: string;
  tooltip: string;
}

interface SidebarAcpProjectDto {
  projectPath: string;
  displayName: string;
  tooltip: string;
  count: number;
  items: SidebarAcpItemDto[];
}

interface SidebarGtdBucketDto {
  status: GtdStatus;
  label: string;
  count: number;
  expanded: boolean;
  items: SidebarSessionDto[];
  remaining: number;
}

interface SidebarNoteDto {
  noteId: string;
  filename: string;
  title: string;
  scope: NoteRecord["scope"];
  gtdStatusLabel?: string;
  updatedLabel: string;
  tooltip: string;
  isTodolist: boolean;
}

interface WebviewIncomingMessage {
  type?: string;
  tab?: string;
  projectKey?: string;
  projectPath?: string;
  expanded?: boolean;
  status?: string;
  target?: string;
  section?: string;
  direction?: string;
  action?: string;
  provider?: string;
  id?: string;
  sortMode?: string;
  handoffTarget?: string;
  noteId?: string;
  ownerKind?: string;
  sessionId?: string;
}

export class SidebarWebviewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewId = "agentResume.panel";

  private view?: vscode.WebviewView;
  private activeTab: SidebarTabId;
  private expandedProjects: Set<string>;
  private expandedGtdStatuses: Set<GtdStatus>;
  private pendingPostTimer: ReturnType<typeof setTimeout> | undefined;
  private descriptionText: string | undefined;

  private sessionCache = new Map<string, AgentSession>();
  private projectCache = new Map<string, ProjectNode>();
  private acpCache = new Map<string, AcpSessionRecord>();
  private noteCache = new Map<string, NoteRecord>();

  constructor(private readonly deps: SidebarDeps) {
    const savedTab = deps.context.workspaceState.get<string>(ACTIVE_TAB_STORAGE_KEY, "sessions");
    this.activeTab = isSidebarTabId(savedTab) ? savedTab : "sessions";
    this.expandedProjects = new Set(
      deps.context.workspaceState.get<string[]>(EXPANDED_PROJECTS_KEY, [])
    );
    const savedGtd = deps.context.workspaceState.get<string[]>(EXPANDED_GTD_KEY, []);
    this.expandedGtdStatuses = new Set(savedGtd.filter(isGtdStatus));
  }

  dispose(): void {
    if (this.pendingPostTimer) {
      clearTimeout(this.pendingPostTimer);
      this.pendingPostTimer = undefined;
    }
  }

  setDescription(description: string | undefined): void {
    this.descriptionText = description;
    if (this.view) {
      this.view.description = description;
    }
  }

  scheduleRefresh(delayMs = 50): void {
    if (!this.view) {
      return;
    }
    if (this.pendingPostTimer) {
      clearTimeout(this.pendingPostTimer);
    }
    this.pendingPostTimer = setTimeout(() => {
      this.pendingPostTimer = undefined;
      void this.postState();
    }, delayMs);
  }

  async refreshLocalizedUi(): Promise<void> {
    if (!this.view) {
      return;
    }
    await this.postState();
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.description = this.descriptionText;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.deps.context.extensionUri, "media"),
        vscode.Uri.joinPath(this.deps.context.extensionUri, "resources", "agents")
      ]
    };
    webviewView.webview.html = this.buildHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((message: WebviewIncomingMessage) => {
      void this.handleMessage(message);
    });
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        this.scheduleRefresh(10);
      }
    });
    webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.view = undefined;
      }
    });
  }

  private buildHtml(webview: vscode.Webview): string {
    const extensionUri = this.deps.context.extensionUri;
    const htmlPath = path.join(extensionUri.fsPath, "media", "sidebarPanel.html");
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, "media", `sidebarPanel.css`)
    );
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, "media", `sidebarPanel.js`)
    );
    const nonce = createNonce();
    return fs
      .readFileSync(htmlPath, "utf8")
      .replaceAll("{{cspSource}}", webview.cspSource)
      .replaceAll("{{nonce}}", nonce)
      .replaceAll("{{styleUri}}", `${styleUri.toString()}?v=${WEBVIEW_ASSET_VERSION}`)
      .replaceAll("{{scriptUri}}", `${scriptUri.toString()}?v=${WEBVIEW_ASSET_VERSION}`);
  }

  private async handleMessage(message: WebviewIncomingMessage): Promise<void> {
    if (!message || typeof message !== "object") {
      return;
    }

    switch (message.type) {
      case "ready":
        await this.postState();
        return;

      case "setTab":
        if (isSidebarTabId(message.tab)) {
          this.activeTab = message.tab;
          await this.deps.context.workspaceState.update(ACTIVE_TAB_STORAGE_KEY, message.tab);
        }
        return;

      case "toggleProject": {
        const key = typeof message.projectKey === "string" ? message.projectKey : "";
        if (!key) {
          return;
        }
        if (message.expanded) {
          this.expandedProjects.add(key);
        } else {
          this.expandedProjects.delete(key);
        }
        await this.deps.context.workspaceState.update(EXPANDED_PROJECTS_KEY, [...this.expandedProjects]);
        await this.postState();
        return;
      }

      case "toggleGtdStatus": {
        if (!isGtdStatus(message.status)) {
          return;
        }
        if (message.expanded) {
          this.expandedGtdStatuses.add(message.status);
        } else {
          this.expandedGtdStatuses.delete(message.status);
        }
        await this.deps.context.workspaceState.update(EXPANDED_GTD_KEY, [...this.expandedGtdStatuses]);
        await this.postState();
        return;
      }

      case "collapseAll":
        this.expandedProjects.clear();
        this.expandedGtdStatuses.clear();
        await Promise.all([
          this.deps.context.workspaceState.update(EXPANDED_PROJECTS_KEY, []),
          this.deps.context.workspaceState.update(EXPANDED_GTD_KEY, [])
        ]);
        await this.postState({ collapseAll: true });
        return;

      case "showMore":
        if (message.target === "recent") {
          this.deps.tree.showMoreRecent();
        } else if (message.target === "projects") {
          this.deps.tree.showMoreProjects();
        } else if (message.target === "archived") {
          this.deps.tree.showMoreArchived();
        } else if (message.target === "projectSessions" && typeof message.projectKey === "string") {
          this.deps.tree.showMoreProjectSessions(message.projectKey);
        } else if (message.target === "gtdStatus" && isGtdStatus(message.status)) {
          this.deps.gtdTree.showMoreStatus(message.status);
        }
        return;

      case "moveSection":
        await this.handleMoveSection(message.section, message.direction);
        return;

      case "toolbarAction":
        await this.handleToolbarAction(message.action);
        return;

      case "sessionAction":
        await this.handleSessionAction(message);
        return;

      case "projectAction":
        await this.handleProjectAction(message);
        return;

      case "acpAction":
        await this.handleAcpAction(message);
        return;

      case "noteAction":
        await this.handleNoteAction(message);
        return;

      case "openMcpSettings":
        await this.deps.onOpenSettingsToMcp();
        return;

      case "configureMcp":
        await vscode.commands.executeCommand("agentResume.configureMcp");
        return;

      case "dismissMcpPromo":
        await this.deps.context.globalState.update(MCP_PROMO_DISMISSED_KEY, true);
        await this.postState();
        return;
    }
  }

  private async handleMoveSection(section?: string, direction?: string): Promise<void> {
    if (!isSectionKind(section) || (direction !== "up" && direction !== "down")) {
      return;
    }
    const order = [...this.deps.tree.getSectionOrder()];
    const index = order.indexOf(section);
    if (index === -1) {
      return;
    }
    const nextIndex = direction === "up" ? index - 1 : index + 1;
    if (nextIndex < 0 || nextIndex >= order.length) {
      return;
    }
    const [item] = order.splice(index, 1);
    order.splice(nextIndex, 0, item);
    await saveSectionOrder(this.deps.context, order);
    this.deps.tree.setSectionOrder(order);
  }

  private async handleToolbarAction(action?: string): Promise<void> {
    switch (action) {
      case "toggleCurrentProjectFilter":
        await vscode.commands.executeCommand("agentResume.toggleCurrentProjectFilter");
        return;
      case "newSession":
        await vscode.commands.executeCommand("agentResume.newSession");
        return;
      case "newAcpChat":
        await vscode.commands.executeCommand("agentResume.newAcpChat");
        return;
      case "search":
        await vscode.commands.executeCommand("agentResume.search");
        return;
      case "openSessionManager":
        await vscode.commands.executeCommand("agentResume.openSessionManager");
        return;
      case "refresh":
        await this.deps.onRefreshSessions();
        return;
      case "refreshAcpChats":
        await this.deps.onRefreshAcpChats();
        return;
      case "refreshNotes":
        await this.deps.onRefreshNotes();
        return;
      case "openSettings":
        await vscode.commands.executeCommand("agentResume.openSettings");
        return;
      case "openAcpSettings":
        await vscode.commands.executeCommand("agentResume.openAcpSettings");
        return;
      case "newNote":
        await vscode.commands.executeCommand("agentResume.newNote");
        return;
      case "importNotes":
        await vscode.commands.executeCommand("agentResume.importNotes");
        return;
      case "filterNotes":
        await vscode.commands.executeCommand("agentResume.filterNotes");
        this.scheduleRefresh(20);
        return;
      case "clearNotesFilter":
        await vscode.commands.executeCommand("agentResume.clearNotesFilter");
        this.scheduleRefresh(20);
        return;
      case "openNotesFolder":
        await vscode.commands.executeCommand("agentResume.openNotesFolder");
        return;
    }
  }

  private async resolveTargetSession(provider?: string, id?: string): Promise<AgentSession | undefined> {
    if (!provider || !id) {
      return undefined;
    }
    const cached = this.sessionCache.get(`${provider}:${id}`);
    if (cached) {
      return cached;
    }
    return resolveSessionById(this.deps.tree, provider as AgentSession["provider"], id);
  }

  private async handleSessionAction(message: WebviewIncomingMessage): Promise<void> {
    const action = message.action;
    if (!action) {
      return;
    }
    if (action === "configureSessionMenu") {
      await this.deps.onOpenSettingsToSessionMenu();
      return;
    }
    const session = await this.resolveTargetSession(message.provider, message.id);
    if (!session) {
      return;
    }
    const node: SessionNode = { kind: "session", session };

    if (action === "handoffTo" && message.handoffTarget) {
      await vscode.commands.executeCommand(`agentResume.handoffTo.${message.handoffTarget}`, node);
      return;
    }

    if (action === "sortProjectSessions" && isProjectSessionSortMode(message.sortMode)) {
      const sortCmd = sortCommandForMode(message.sortMode);
      await vscode.commands.executeCommand(sortCmd, node);
      return;
    }

    const commandMap: Record<string, string> = {
      openSession: session.provider === "chat" ? "agentResume.openChatSession" : "agentResume.openSession",
      copyResumeCommand: "agentResume.copyResumeCommand",
      openFolder: "agentResume.openFolder",
      openProject: "agentResume.openProject",
      openInGhostty: "agentResume.openInGhostty",
      previewSession: "agentResume.previewSession",
      renameSession: "agentResume.renameSession",
      archiveSession: "agentResume.archiveSession",
      unarchiveSession: "agentResume.unarchiveSession",
      autoRenameSession: "agentResume.autoRenameSession",
      setGtdStatus: "agentResume.setSessionGtdStatus",
      openSessionNote: "agentResume.openSessionNote",
      newSessionNote: "agentResume.newSessionNote",
      deleteSessionNote: "agentResume.deleteSessionNote",
      openInHerdr: "agentResume.openInHerdr",
      openInCodexApp: "agentResume.openInCodexApp",
      openInClaudeCodePanel: "agentResume.openInClaudeCodePanel",
      openInCodexIdePanel: "agentResume.openInCodexIdePanel",
      revealInHerdrTerminal: "agentResume.revealInHerdrTerminal",
      linkHerdrTerminal: "agentResume.linkHerdrTerminal",
      unlinkHerdrTerminal: "agentResume.unlinkHerdrTerminal"
    };
    const cmd = commandMap[action];
    if (cmd) {
      await vscode.commands.executeCommand(cmd, node);
    }
  }

  private async handleProjectAction(message: WebviewIncomingMessage): Promise<void> {
    const action = message.action;
    if (!action) {
      return;
    }
    if (action === "configureProjectMenu") {
      await this.deps.onOpenSettingsToProjectMenu();
      return;
    }

    const projectNode: ProjectNode | undefined =
      (message.projectKey ? this.projectCache.get(message.projectKey) : undefined) ??
      (message.projectPath
        ? { kind: "project", projectPath: message.projectPath, sessions: [] }
        : undefined);
    if (!projectNode) {
      return;
    }

    if (action === "sortSessions" && isProjectSessionSortMode(message.sortMode)) {
      await vscode.commands.executeCommand(sortCommandForMode(message.sortMode), projectNode);
      return;
    }

    const commandMap: Record<string, string> = {
      favorite: "agentResume.favoriteProject",
      unfavorite: "agentResume.unfavoriteProject",
      setProjectAlias: "agentResume.setProjectAlias",
      openFolder: "agentResume.openFolder",
      openProject: "agentResume.openProject",
      openInGhostty: "agentResume.openInGhostty",
      newChatSession: "agentResume.newChatSession",
      newCodexSession: "agentResume.newCodexSession",
      newClaudeSession: "agentResume.newClaudeSession",
      newAgySession: "agentResume.newAgySession",
      newGrokSession: "agentResume.newGrokSession",
      newOpenCodeSession: "agentResume.newOpenCodeSession",
      newPiSession: "agentResume.newPiSession",
      newPrimeSession: "agentResume.newPrimeSession",
      newOmpSession: "agentResume.newOmpSession",
      newAlmaSession: "agentResume.newAlmaSession",
      newCodexAppSession: "agentResume.newCodexAppSession",
      openProjectNote: "agentResume.openProjectNote",
      newProjectNote: "agentResume.newProjectNote",
      deleteProjectNote: "agentResume.deleteProjectNote",
      archiveProject: "agentResume.archiveProject",
      unarchiveProject: "agentResume.unarchiveProject"
    };
    const cmd = commandMap[action];
    if (cmd) {
      await vscode.commands.executeCommand(cmd, projectNode);
    }
  }

  private async handleAcpAction(message: WebviewIncomingMessage): Promise<void> {
    const action = message.action;
    if (!action) {
      return;
    }

    if (action === "newChatSession" || action === "openProjectNote" || action === "deleteProjectNote") {
      if (!message.projectPath) {
        return;
      }
      const node: AcpChatTreeNode = { kind: "project", projectPath: message.projectPath, records: [] };
      const cmdMap: Record<string, string> = {
        newChatSession: "agentResume.newChatSession",
        openProjectNote: "agentResume.openProjectNote",
        deleteProjectNote: "agentResume.deleteProjectNote"
      };
      await vscode.commands.executeCommand(cmdMap[action], node);
      return;
    }

    if (!message.id) {
      return;
    }
    const record =
      this.acpCache.get(message.id) ?? (await getAcpRecord(panelHomeFromConfig(), message.id));
    if (!record) {
      return;
    }
    const node: AcpChatTreeNode = { kind: "chat", record };

    if (action === "handoffTo" && message.handoffTarget) {
      await vscode.commands.executeCommand(`agentResume.handoffTo.${message.handoffTarget}`, node);
      return;
    }

    const cmdMap: Record<string, string> = {
      openAcpChat: "agentResume.openAcpChat",
      renameAcpChat: "agentResume.renameAcpChat",
      openSessionNote: "agentResume.openSessionNote",
      newSessionNote: "agentResume.newSessionNote",
      deleteSessionNote: "agentResume.deleteSessionNote"
    };
    const cmd = cmdMap[action];
    if (cmd) {
      await vscode.commands.executeCommand(cmd, node);
    }
  }

  private async handleNoteAction(message: WebviewIncomingMessage): Promise<void> {
    const action = message.action;
    if (!action) {
      return;
    }

    if (action === "newNote" || action === "importNotes") {
      let node: NotesTreeNode | undefined;
      if (message.ownerKind === "libraryRoot") {
        node = { kind: "libraryRoot", notes: [] };
      } else if (message.ownerKind === "project" && message.projectPath) {
        node = { kind: "project", projectPath: message.projectPath, notes: [] };
      } else if (message.ownerKind === "session" && message.provider && message.sessionId) {
        node = {
          kind: "session",
          provider: message.provider,
          sessionId: message.sessionId,
          projectPath: message.projectPath,
          notes: []
        };
      } else if (message.noteId) {
        const record =
          this.noteCache.get(message.noteId) ?? (await this.deps.notesStore.getNote(message.noteId));
        if (record) {
          node = { kind: "note", note: record };
        }
      }
      const cmd = action === "newNote" ? "agentResume.newNote" : "agentResume.importNotes";
      await vscode.commands.executeCommand(cmd, node);
      return;
    }

    if (!message.noteId) {
      return;
    }
    const record =
      this.noteCache.get(message.noteId) ?? (await this.deps.notesStore.getNote(message.noteId));
    if (!record) {
      return;
    }
    const node: NotesTreeNode = { kind: "note", note: record };

    const cmdMap: Record<string, string> = {
      openNote: "agentResume.openNote",
      setNoteGtdStatus: "agentResume.setNoteGtdStatus",
      renameNote: "agentResume.renameNote",
      moveNote: "agentResume.moveNote",
      deleteNote: "agentResume.deleteNote",
      revealNoteInOS: "agentResume.revealNoteInOS",
      copyNotePath: "agentResume.copyNotePath",
      sendNoteToHerdr: "agentResume.sendNoteToHerdr"
    };
    const cmd = cmdMap[action];
    if (cmd) {
      await vscode.commands.executeCommand(cmd, node);
    }
  }

  private serializeSession(session: AgentSession, showProjectName: boolean): SidebarSessionDto {
    this.sessionCache.set(`${session.provider}:${session.id}`, session);
    const details = this.deps.tree.getSessionDisplayDetails(session);
    const label = showProjectName
      ? `${this.deps.tree.getProjectDisplayName(session.projectPath)} · ${details.label}`
      : details.label;
    return {
      provider: session.provider,
      acpProvider: session.acpProvider,
      id: session.id,
      projectPath: session.projectPath,
      label,
      description: details.description,
      tooltip: details.tooltip,
      gtdStatusLabel: details.gtdStatusLabel,
      hasNote: details.hasNote,
      herdrKind: classifyHerdrMatch(details.herdrMatch),
      canHandoff: HANDOFF_SOURCE_PROVIDERS.has(session.provider),
      ...(session.panelArchived ? { panelArchived: true } : {})
    };
  }

  private async buildSessionsTab() {
    const roots = await this.deps.tree.getChildren();
    const warnings: string[] = [];
    const sectionOrder: SectionKind[] = [];
    for (const root of roots) {
      if (root.kind === "warning") {
        warnings.push(root.message);
      } else if (
        root.kind === "recentRoot" ||
        root.kind === "favoritesRoot" ||
        root.kind === "projectsRoot" ||
        root.kind === "archivedRoot"
      ) {
        sectionOrder.push(root.kind);
      }
    }

    const recentChildren = await this.deps.tree.getChildren({ kind: "recentRoot" });
    const recentItems: SidebarSessionDto[] = [];
    let recentRemaining = 0;
    let recentEmptyMessage: string | undefined;
    for (const child of recentChildren) {
      if (child.kind === "session") {
        recentItems.push(this.serializeSession(child.session, Boolean(child.showProjectName)));
      } else if (child.kind === "showMoreRecent") {
        recentRemaining = child.remaining;
      } else if (child.kind === "empty") {
        recentEmptyMessage = child.message ?? t("tree.noSessionsFound");
      }
    }

    const buildProjects = async (rootKind: "favoritesRoot" | "projectsRoot") => {
      const children = await this.deps.tree.getChildren({ kind: rootKind });
      const items: SidebarProjectDto[] = [];
      let remaining = 0;
      for (const child of children) {
        if (child.kind === "showMoreProjects") {
          remaining = child.remaining;
          continue;
        }
        if (child.kind !== "project") {
          continue;
        }
        const key = child.groupKey ?? projectTreeItemId(child.projectPath);
        this.projectCache.set(key, child);
        const expanded = this.expandedProjects.has(key);
        const sessions: SidebarSessionDto[] = [];
        let projectRemaining = 0;
        if (expanded) {
          const projectChildren = await this.deps.tree.getChildren(child);
          for (const pc of projectChildren) {
            if (pc.kind === "session") {
              sessions.push(this.serializeSession(pc.session, false));
            } else if (pc.kind === "showMoreProjectSessions") {
              projectRemaining = pc.remaining;
            }
          }
        }
        items.push({
          key,
          projectPath: child.projectPath,
          displayName: this.deps.tree.getProjectDisplayName(child.projectPath),
          sessionCount: child.sessionCount ?? child.sessions.length,
          favorited: Boolean(child.favorited),
          hasNote: this.deps.tree.hasProjectNote(child.projectPath),
          tooltip: this.deps.tree.getProjectTooltipText(child.projectPath),
          sortMode: getProjectSessionSortMode(this.deps.context, child.projectPath),
          expanded,
          sessions,
          remaining: projectRemaining
        });
      }
      return { items, remaining };
    };

    const buildArchived = async () => {
      const children = await this.deps.tree.getChildren({ kind: "archivedRoot" });
      const projects: SidebarProjectDto[] = [];
      const sessions: SidebarSessionDto[] = [];
      let remaining = 0;
      let emptyMessage: string | undefined;
      for (const child of children) {
        if (child.kind === "empty") {
          emptyMessage = child.message;
          continue;
        }
        if (child.kind === "showMoreArchived") {
          remaining = child.remaining;
          continue;
        }
        if (child.kind === "project") {
          const key = child.groupKey ?? `archived:${projectTreeItemId(child.projectPath)}`;
          this.projectCache.set(key, child);
          const expanded = this.expandedProjects.has(key);
          const projectSessions: SidebarSessionDto[] = [];
          let projectRemaining = 0;
          if (expanded) {
            const projectChildren = await this.deps.tree.getChildren(child);
            for (const pc of projectChildren) {
              if (pc.kind === "session") {
                projectSessions.push(this.serializeSession(pc.session, false));
              } else if (pc.kind === "showMoreProjectSessions") {
                projectRemaining = pc.remaining;
              }
            }
          }
          projects.push({
            key,
            projectPath: child.projectPath,
            displayName: this.deps.tree.getProjectDisplayName(child.projectPath),
            sessionCount: child.sessionCount ?? child.sessions.length,
            favorited: false,
            archived: true,
            hasNote: this.deps.tree.hasProjectNote(child.projectPath),
            tooltip: this.deps.tree.getProjectTooltipText(child.projectPath),
            sortMode: getProjectSessionSortMode(this.deps.context, child.projectPath),
            expanded,
            sessions: projectSessions,
            remaining: projectRemaining
          });
          continue;
        }
        if (child.kind === "session") {
          sessions.push(this.serializeSession(child.session, Boolean(child.showProjectName)));
        }
      }
      return {
        projects,
        sessions,
        remaining,
        emptyMessage,
        totalCount: projects.length + sessions.length + remaining
      };
    };

    const [favorites, projects, archived] = await Promise.all([
      buildProjects("favoritesRoot"),
      buildProjects("projectsRoot"),
      buildArchived()
    ]);

    return {
      warnings,
      sectionOrder,
      recent: {
        items: recentItems,
        remaining: recentRemaining,
        emptyMessage: recentEmptyMessage
      },
      favorites: favorites.items,
      projects,
      archived
    };
  }

  private buildAcpTab() {
    const roots = this.deps.acpTree.getChildren();
    const warnings: string[] = [];
    let emptyKind: "empty" | "filterEmpty" | undefined;
    for (const root of roots) {
      if (root.kind === "warning") {
        warnings.push(root.message);
      } else if (root.kind === "empty") {
        emptyKind = "empty";
      } else if (root.kind === "filterEmpty") {
        emptyKind = "filterEmpty";
      }
    }

    const toDto = (record: AcpSessionRecord): SidebarAcpItemDto => {
      this.acpCache.set(record.id, record);
      return {
        id: record.id,
        provider: record.provider,
        title: record.title || t("tree.acp.defaultTitle"),
        projectPath: record.projectPath,
        projectName: this.deps.acpTree.getProjectDisplayName(record.projectPath),
        description: t("tree.acp.description", record.provider, relativeTime(record.updatedAt)),
        tooltip: this.deps.acpTree.getChatTooltipText(record)
      };
    };

    const recent = this.deps.acpTree
      .getChildren({ kind: "recentRoot" })
      .filter((n): n is Extract<AcpChatTreeNode, { kind: "chat" }> => n.kind === "chat")
      .map((n) => toDto(n.record));

    const projects: SidebarAcpProjectDto[] = this.deps.acpTree
      .getChildren({ kind: "projectsRoot" })
      .filter((n): n is Extract<AcpChatTreeNode, { kind: "project" }> => n.kind === "project")
      .map((n) => ({
        projectPath: n.projectPath,
        displayName: this.deps.acpTree.getProjectDisplayName(n.projectPath),
        tooltip: this.deps.acpTree.getProjectTooltipText(n.projectPath),
        count: n.records.length,
        items: n.records.map(toDto)
      }));

    return {
      warnings,
      emptyMessage:
        emptyKind === "filterEmpty"
          ? t("tree.currentProjectFilter.emptyAcp")
          : emptyKind === "empty"
            ? t("tree.acp.noChatsYet")
            : undefined,
      recent,
      projects
    };
  }

  private async buildGtdTab() {
    const roots = await this.deps.gtdTree.getChildren();
    const warnings: string[] = [];
    let emptyMessage: string | undefined;
    const buckets: SidebarGtdBucketDto[] = [];

    for (const root of roots) {
      if (root.kind === "warning") {
        warnings.push(root.message);
      } else if (root.kind === "filterEmpty") {
        emptyMessage = t("tree.currentProjectFilter.emptyGtd");
      } else if (root.kind === "empty") {
        emptyMessage = t("tree.gtd.noTaggedSessions");
      } else if (root.kind === "status") {
        const expanded = this.expandedGtdStatuses.has(root.status);
        const items: SidebarSessionDto[] = [];
        let remaining = 0;
        if (expanded && root.count > 0) {
          const children = await this.deps.gtdTree.getChildren(root);
          for (const child of children) {
            if (child.kind === "session") {
              items.push(this.serializeSession(child.session, false));
            } else if (child.kind === "showMoreStatus") {
              remaining = child.remaining;
            }
          }
        }
        buckets.push({
          status: root.status,
          label: gtdStatusLabel(root.status),
          count: root.count,
          expanded,
          items,
          remaining
        });
      }
    }

    return { warnings, emptyMessage, buckets };
  }

  private buildNotesTab() {
    const roots = this.deps.notesTree.getChildren();
    const filterText = this.deps.notesTree.getFilter();
    let emptyKind: "empty" | "filterEmpty" | undefined;
    let libraryNotes: SidebarNoteDto[] = [];

    const serializeNote = (note: NoteRecord): SidebarNoteDto => {
      this.noteCache.set(note.noteId, note);
      return {
        noteId: note.noteId,
        filename: note.filename,
        title: note.title ?? note.filename,
        scope: note.scope,
        gtdStatusLabel: note.gtdStatus ? gtdStatusLabel(note.gtdStatus) : undefined,
        updatedLabel: relativeTime(note.updatedAtMs),
        tooltip: [note.title, note.relMdPath, note.contentPreview].filter(Boolean).join("\n"),
        isTodolist: note.filename === "todolist.md"
      };
    };

    let hasLibraryRoot = false;
    for (const root of roots) {
      if (root.kind === "empty") {
        emptyKind = "empty";
      } else if (root.kind === "filterEmpty") {
        emptyKind = "filterEmpty";
      } else if (root.kind === "libraryRoot") {
        hasLibraryRoot = true;
        libraryNotes = root.notes.map(serializeNote);
      }
    }

    const projectGroups = emptyKind
      ? []
      : this.deps.notesTree
          .getChildren({ kind: "projectsRoot" })
          .filter((n): n is Extract<NotesTreeNode, { kind: "project" }> => n.kind === "project")
          .map((n) => ({
            projectPath: n.projectPath,
            displayName: this.deps.tree.getProjectDisplayName(n.projectPath),
            notes: n.notes.map(serializeNote)
          }));

    const sessionGroups = emptyKind
      ? []
      : this.deps.notesTree
          .getChildren({ kind: "sessionsRoot" })
          .filter((n): n is Extract<NotesTreeNode, { kind: "session" }> => n.kind === "session")
          .map((n) => {
            const projectName = n.projectPath ? this.deps.tree.getProjectDisplayName(n.projectPath) : undefined;
            return {
              provider: n.provider,
              sessionId: n.sessionId,
              projectPath: n.projectPath,
              title: n.title || n.sessionId,
              subtitle: [n.provider, projectName].filter(Boolean).join(" · "),
              orphaned: !n.title,
              notes: n.notes.map(serializeNote)
            };
          });

    return {
      filterText,
      emptyKind,
      hasLibraryRoot,
      libraryNotes,
      projectGroups,
      sessionGroups
    };
  }

  private buildMenuConfig() {
    const config = vscode.workspace.getConfiguration("agentResume");
    return {
      project: {
        mainActions: loadMainActions(config),
        itemOrder: loadItemOrder(config),
        labels: getProjectMenuActionLabels()
      },
      session: {
        mainActions: loadMainSessionActions(config),
        itemOrder: loadSessionItemOrder(config),
        labels: getSessionMenuActionLabels()
      },
      handoffCliTargets: CLI_HANDOFF_TARGETS.map((provider) => ({
        provider,
        label: getHandoffTargetLabel(provider)
      })),
      handoffAcpTargets: ACP_HANDOFF_TARGETS.map((provider) => ({
        provider,
        label: getHandoffTargetLabel(provider)
      })),
      sortModes: [
        { mode: "updatedDesc", label: t("menu.sort.updatedDesc") },
        { mode: "updatedAsc", label: t("menu.sort.updatedAsc") },
        { mode: "titleAsc", label: t("menu.sort.titleAsc") },
        { mode: "titleDesc", label: t("menu.sort.titleDesc") }
      ]
    };
  }

  private async postState(extra?: { collapseAll?: boolean }): Promise<void> {
    if (!this.view) {
      return;
    }

    this.sessionCache.clear();
    this.projectCache.clear();
    this.acpCache.clear();
    this.noteCache.clear();

    const [sessionsTab, gtdTab] = await Promise.all([
      this.buildSessionsTab(),
      this.buildGtdTab()
    ]);
    const acpTab = this.buildAcpTab();
    const notesTab = this.buildNotesTab();

    const tracker = getHerdrSessionTracker();
    const mcpPromoDismissed = this.deps.context.globalState.get<boolean>(MCP_PROMO_DISMISSED_KEY, false);
    const showMcpPromo = !mcpPromoDismissed && getMcpStatusSummary().registeredClients.length === 0;
    await this.view.webview.postMessage({
      type: "state",
      activeTab: this.activeTab,
      collapseAll: Boolean(extra?.collapseAll),
      uiStrings: getSidebarPanelUiStrings(),
      providerIcons: buildWebviewAgentIconMap(this.view.webview, this.deps.context.extensionUri),
      currentProjectFilter: {
        enabled: this.deps.currentProjectFilter.isEnabled(),
        description: this.deps.currentProjectFilter.getDescriptionLabel() ?? ""
      },
      capabilities: {
        herdrAvailable: Boolean(tracker?.isDaemonAvailable()),
        codexIdePanelEnabled: isCodexIdePanelResumeAvailable()
      },
      mcpPromo: {
        visible: showMcpPromo
      },
      menuConfig: this.buildMenuConfig(),
      sessionsTab,
      acpTab,
      gtdTab,
      notesTab
    });
  }
}

function classifyHerdrMatch(
  match?: HerdrSessionMatch
): SidebarSessionDto["herdrKind"] {
  if (!match) {
    return undefined;
  }
  if (match.kind === "unlinked") {
    return "unlinked";
  }
  if (match.kind === "live") {
    if (match.agentState === "blocked" || match.agentState === "error") {
      return "needsYou";
    }
    if (match.agentState === "working") {
      return "working";
    }
    if (match.agentState === "done") {
      return "done";
    }
    if (match.agentState === "idle") {
      return "idle";
    }
    return "live";
  }
  return "recorded";
}

function sortCommandForMode(mode: ProjectSessionSortMode): string {
  switch (mode) {
    case "updatedAsc":
      return "agentResume.sortProjectSessionsUpdatedAsc";
    case "titleAsc":
      return "agentResume.sortProjectSessionsTitleAsc";
    case "titleDesc":
      return "agentResume.sortProjectSessionsTitleDesc";
    case "updatedDesc":
    default:
      return "agentResume.sortProjectSessionsUpdatedDesc";
  }
}

function isSidebarTabId(value: unknown): value is SidebarTabId {
  return value === "sessions" || value === "acp" || value === "gtd" || value === "notes";
}

function isSectionKind(value: unknown): value is SectionKind {
  return (
    value === "recentRoot" ||
    value === "favoritesRoot" ||
    value === "projectsRoot" ||
    value === "archivedRoot"
  );
}

function isGtdStatus(value: unknown): value is GtdStatus {
  return typeof value === "string" && (GTD_STATUSES as readonly string[]).includes(value);
}

function isProjectSessionSortMode(value: unknown): value is ProjectSessionSortMode {
  return (
    value === "updatedDesc" ||
    value === "updatedAsc" ||
    value === "titleAsc" ||
    value === "titleDesc"
  );
}

function createNonce(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 32; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

export type { ProjectMenuAction, SessionMenuAction };
