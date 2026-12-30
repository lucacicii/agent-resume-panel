import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { AcpChatTreeNode } from "../acp/acpChatTree";
import { getAcpRecord } from "../acp/store";
import { panelHomeFromConfig } from "../acp/config";
import { GTD_STATUSES, GtdStatus } from "../catalog/gtd";
import { NoteDirectoryRecord, NoteRecord } from "../catalog/notes";
import { SessionKindFilter } from "../catalog/query";
import { resolveSessionById } from "../catalog/resolve";
import { CurrentProjectFilterController } from "../filter/currentProjectFilter";
import { GtdTreeNode, GtdTreeProvider, gtdStatusLabel } from "../gtd/gtdTree";
import {
  getAcpHandoffTargets,
  getCliHandoffTargets,
  getHandoffTargetLabel,
  isHandoffSourceProvider
} from "../handoff/targets";
import { AgentSession, basenameOrPath } from "../history";
import { SessionStatusService } from "../status/sessionStatusService";
import {
  ActiveSessionRuntimeState,
  SessionRuntimeState,
  SessionRuntimeStatus,
  SessionStatusSource,
  formatProgressText
} from "../status/types";
import { t } from "../i18n";
import { buildWebviewAgentIconMap } from "../icons/agentIcons";
import { extensionAgentHooks } from "../providers/extensionHooks";
import {
  getProjectMenuActionLabels,
  loadProjectMenuSettings,
  ProjectMenuAction
} from "../menu/projectContextMenu";
import {
  getSessionMenuActionLabels,
  loadSessionMenuSettings,
  SessionMenuAction
} from "../menu/sessionContextMenu";
import { getMcpStatusSummary } from "../mcp/configureMcpCommand";
import { NotesStore } from "../notes/notesStore";
import { NotesTreeNode, NotesTreeProvider } from "../notes/notesTree";
import { filterProjectNames } from "../projects/projectNameFilter";
import { DISPATCH_LABEL_CHAT, providerRegistry } from "@agent-resume/core/extension";
import { mapDispatchStatus } from "../dispatch/dispatchTasks";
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
import { promptReloadWindow } from "../upgrade/contributionSync";
import type { SidebarWhatsNewNotice } from "../upgrade/whatsNew";
import {
  runHerdrRecommendationAction,
  type HerdrRecommendationAction
} from "../herdr/herdrPrompts";
import { getSidebarPanelUiStrings } from "../webview/uiStrings";

export type SidebarTabId = "sessions" | "gtd" | "notes";

const ACTIVE_TAB_STORAGE_KEY = "agentResume.sidebar.activeTab";
const SESSION_KIND_FILTER_KEY = "agentResume.sidebar.sessionKindFilter";
const EXPANDED_PROJECTS_KEY = "agentResume.sidebar.expandedProjects";
const COLLAPSED_PROJECT_PARENTS_KEY = "agentResume.sidebar.collapsedProjectParents";
const EXPANDED_GTD_KEY = "agentResume.sidebar.expandedGtd";
const MCP_PROMO_DISMISSED_KEY = "agentResume.sidebar.mcpPromoDismissed";
/** Hard stop for the Projects name filter; keeps huge workspaces responsive. */
const PROJECT_NAME_FILTER_LIMIT = 200;
const WEBVIEW_ASSET_VERSION = "21";

function isHerdrRecommendationAction(value: unknown): value is HerdrRecommendationAction {
  return value === "installCore" || value === "installBridge" || value === "learnMore";
}

function buildWebviewProviderMeta() {
  const actionToProvider: Record<string, string> = {};
  const acpProviders: string[] = [];
  const displayNames: Record<string, string> = {};
  const sessionActionsByProvider: Record<string, string[]> = {};
  const codexIdePanelEnabled = isCodexIdePanelResumeAvailable();
  for (const plugin of providerRegistry.all()) {
    const { id, label, newSessionActionId, acp } = plugin.manifest;
    displayNames[id] = label;
    if (newSessionActionId) {
      actionToProvider[newSessionActionId] = id;
    }
    if (id === "codex") {
      actionToProvider.newCodexAppSession = id;
    }
    if (acp) {
      acpProviders.push(id);
    }
    const sessionActions = extensionAgentHooks.get(id)?.sessionMenuActions?.({ codexIdePanelEnabled });
    if (sessionActions?.length) {
      sessionActionsByProvider[id] = sessionActions;
    }
  }
  return { actionToProvider, acpProviders, displayNames, sessionActionsByProvider };
}

export interface SidebarDeps {
  context: vscode.ExtensionContext;
  tree: SessionTreeProvider;
  gtdTree: GtdTreeProvider;
  notesTree: NotesTreeProvider;
  notesStore: NotesStore;
  currentProjectFilter: CurrentProjectFilterController;
  statusService?: SessionStatusService;
  onOpenActiveSwitcher?: (filterState?: ActiveSessionRuntimeState) => Promise<void>;
  onRefreshSessions: () => Promise<void>;
  onRefreshNotes: () => Promise<void>;
  onOpenSettingsToProjectMenu: () => Promise<void>;
  onOpenSettingsToSessionMenu: () => Promise<void>;
  onOpenSettingsToMcp: () => Promise<void>;
  onNewAcpChat: () => Promise<void>;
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
  runtimeStatus?: {
    source: SessionStatusSource;
    state: SessionRuntimeState;
    inactiveKind?: "recorded" | "unlinked";
    detail?: string;
    progress?: string;
  };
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
  activeState?: ActiveSessionRuntimeState;
  tooltip: string;
  sortMode: ProjectSessionSortMode;
  expanded: boolean;
  sessions: SidebarSessionDto[];
  childProjects?: SidebarProjectDto[];
  remaining: number;
}

type SidebarGtdItemDto =
  | { kind: "session"; session: SidebarSessionDto }
  | { kind: "note"; note: SidebarNoteDto };

interface SidebarGtdBucketDto {
  status: GtdStatus;
  label: string;
  count: number;
  expanded: boolean;
  items: SidebarGtdItemDto[];
  remaining: number;
}

interface SidebarNoteDto {
  noteId: string;
  filename: string;
  title: string;
  scope: NoteRecord["scope"];
  relDir: string;
  archived?: boolean;
  gtdStatusLabel?: string;
  updatedLabel: string;
  tooltip: string;
  isTodolist: boolean;
}

interface SidebarNoteFolderDto {
  relDir: string;
  name: string;
  scope: NoteRecord["scope"];
  archived?: boolean;
  folders: SidebarNoteFolderDto[];
  notes: SidebarNoteDto[];
  totalCount: number;
}

interface WebviewIncomingMessage {
  type?: string;
  tab?: string;
  kind?: string;
  projectKey?: string;
  projectPath?: string;
  expanded?: boolean;
  status?: string;
  target?: string;
  section?: string;
  direction?: string;
  action?: string;
  provider?: string;
  acpProvider?: string;
  id?: string;
  sortMode?: string;
  handoffTarget?: string;
  noteId?: string;
  relDir?: string;
  ownerKind?: string;
  sessionId?: string;
  query?: string;
}

export class SidebarWebviewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewId = "agentResume.panel";

  private view?: vscode.WebviewView;
  private activeTab: SidebarTabId;
  private expandedProjects: Set<string>;
  private collapsedProjectParents: Set<string>;
  private expandedGtdStatuses: Set<GtdStatus>;
  private pendingPostTimer: ReturnType<typeof setTimeout> | undefined;
  private descriptionText: string | undefined;
  private webviewReadyReceived = false;
  private readyWatchdogTimer: ReturnType<typeof setTimeout> | undefined;
  private readyReloadAttempts = 0;
  private reloadPromptShown = false;
  private viewDisposables: vscode.Disposable[] = [];
  private pendingWhatsNew:
    | { id: number; notice: SidebarWhatsNewNotice; onShown?: () => void; shown: boolean }
    | undefined;
  private nextWhatsNewId = 1;

  private sessionCache = new Map<string, AgentSession>();
  private projectCache = new Map<string, ProjectNode>();
  private projectNameFilter = "";
  private noteCache = new Map<string, NoteRecord>();
  private noteFolderCache = new Map<string, NotesTreeNode>();

  constructor(private readonly deps: SidebarDeps) {
    const savedTab = deps.context.workspaceState.get<string>(ACTIVE_TAB_STORAGE_KEY, "sessions");
    const savedKind = deps.context.workspaceState.get<string>(SESSION_KIND_FILTER_KEY, "all");
    if (savedTab === "acp") {
      this.activeTab = "sessions";
      deps.tree.setSessionKindFilter("acp");
      void deps.context.workspaceState.update(ACTIVE_TAB_STORAGE_KEY, "sessions");
      void deps.context.workspaceState.update(SESSION_KIND_FILTER_KEY, "acp");
    } else {
      this.activeTab = isSidebarTabId(savedTab) ? savedTab : "sessions";
      deps.tree.setSessionKindFilter(isSessionKindFilter(savedKind) ? savedKind : "all");
    }
    this.expandedProjects = new Set(
      deps.context.workspaceState.get<string[]>(EXPANDED_PROJECTS_KEY, [])
    );
    this.collapsedProjectParents = new Set(
      deps.context.workspaceState.get<string[]>(COLLAPSED_PROJECT_PARENTS_KEY, [])
    );
    const savedGtd = deps.context.workspaceState.get<string[]>(EXPANDED_GTD_KEY, []);
    this.expandedGtdStatuses = new Set(savedGtd.filter(isGtdStatus));
  }

  dispose(): void {
    if (this.pendingPostTimer) {
      clearTimeout(this.pendingPostTimer);
      this.pendingPostTimer = undefined;
    }
    if (this.statusPatchTimer) {
      clearTimeout(this.statusPatchTimer);
      this.statusPatchTimer = undefined;
    }
    this.clearReadyWatchdog();
    this.disposeViewListeners();
  }

  private clearReadyWatchdog(): void {
    if (this.readyWatchdogTimer) {
      clearTimeout(this.readyWatchdogTimer);
      this.readyWatchdogTimer = undefined;
    }
  }

  private disposeViewListeners(): void {
    while (this.viewDisposables.length > 0) {
      this.viewDisposables.pop()?.dispose();
    }
  }

  private scheduleReadyWatchdog(webviewView: vscode.WebviewView): void {
    this.clearReadyWatchdog();
    if (this.webviewReadyReceived || this.view !== webviewView) {
      return;
    }
    this.readyWatchdogTimer = setTimeout(() => {
      this.readyWatchdogTimer = undefined;
      if (this.view !== webviewView || this.webviewReadyReceived || !webviewView.visible) {
        return;
      }
      if (this.readyReloadAttempts < 2) {
        this.readyReloadAttempts += 1;
        webviewView.webview.html = this.buildHtml(webviewView.webview, Date.now());
        this.scheduleRefresh(80);
        this.scheduleReadyWatchdog(webviewView);
        return;
      }
      if (!this.reloadPromptShown) {
        this.reloadPromptShown = true;
        void promptReloadWindow(t("warning.webviewReloadRequired"));
      }
    }, 1800);
    if (typeof this.readyWatchdogTimer.unref === "function") {
      this.readyWatchdogTimer.unref();
    }
  }

  setDescription(description: string | undefined): void {
    this.descriptionText = description;
    if (this.view) {
      this.view.description = description;
    }
  }

  showWhatsNewNotice(notice: SidebarWhatsNewNotice, options?: { onShown?: () => void; reveal?: boolean }): void {
    this.pendingWhatsNew = {
      id: this.nextWhatsNewId,
      notice,
      onShown: options?.onShown,
      shown: false
    };
    this.nextWhatsNewId += 1;
    if (options?.reveal) {
      void (async () => {
        try {
          await vscode.commands.executeCommand("workbench.view.extension.agentResume");
          await vscode.commands.executeCommand(`${SidebarWebviewProvider.viewId}.focus`);
        } catch {
          // The view may already be visible; refresh below still posts the notice.
        }
        this.scheduleRefresh(20);
      })();
      return;
    }
    this.scheduleRefresh(10);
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
      void this.postState().catch((error) => {
        console.error("[agent-resume] sidebar postState failed:", error);
      });
    }, delayMs);
  }

  // --- Tab payload caching -------------------------------------------------
  // Hidden tabs rarely change; rebuild them only when their source tree fired an event.
  // The posted message keeps the exact same shape (all three tabs always present).
  private dirtyTabs = new Set<SidebarTabId>(["sessions", "gtd", "notes"]);
  private cachedSessionsTab: Awaited<ReturnType<SidebarWebviewProvider["buildSessionsTab"]>> | undefined;
  private cachedGtdTab: Awaited<ReturnType<SidebarWebviewProvider["buildGtdTab"]>> | undefined;
  private cachedNotesTab: ReturnType<SidebarWebviewProvider["buildNotesTab"]> | undefined;

  private tabDirtyGen: Record<SidebarTabId, number> = {
    sessions: 0,
    gtd: 0,
    notes: 0
  };

  markTabsDirty(tabs: readonly SidebarTabId[]): void {
    for (const tab of tabs) {
      this.dirtyTabs.add(tab);
      this.tabDirtyGen[tab]++;
    }
  }

  markAllTabsDirty(): void {
    this.dirtyTabs = new Set<SidebarTabId>(["sessions", "gtd", "notes"]);
    this.tabDirtyGen.sessions++;
    this.tabDirtyGen.gtd++;
    this.tabDirtyGen.notes++;
    this.cachedSessionsTab = undefined;
    this.cachedGtdTab = undefined;
    this.cachedNotesTab = undefined;
  }

  private async getCachedSessionsTab(): Promise<Awaited<ReturnType<SidebarWebviewProvider["buildSessionsTab"]>>> {
    if (this.dirtyTabs.has("sessions") || this.cachedSessionsTab === undefined) {
      const gen = this.tabDirtyGen.sessions;
      this.dirtyTabs.delete("sessions");
      const built = await this.buildSessionsTab();
      if (this.tabDirtyGen.sessions === gen) {
        this.cachedSessionsTab = built;
      } else {
        this.dirtyTabs.add("sessions");
      }
      return built;
    }
    return this.cachedSessionsTab;
  }

  private async getCachedGtdTab(): Promise<Awaited<ReturnType<SidebarWebviewProvider["buildGtdTab"]>>> {
    if (this.dirtyTabs.has("gtd") || this.cachedGtdTab === undefined) {
      const gen = this.tabDirtyGen.gtd;
      this.dirtyTabs.delete("gtd");
      const built = await this.buildGtdTab();
      if (this.tabDirtyGen.gtd === gen) {
        this.cachedGtdTab = built;
      } else {
        this.dirtyTabs.add("gtd");
      }
      return built;
    }
    return this.cachedGtdTab;
  }

  private getCachedNotesTab(): ReturnType<SidebarWebviewProvider["buildNotesTab"]> {
    if (this.dirtyTabs.has("notes") || this.cachedNotesTab === undefined) {
      const gen = this.tabDirtyGen.notes;
      this.dirtyTabs.delete("notes");
      const built = this.buildNotesTab();
      if (this.tabDirtyGen.notes === gen) {
        this.cachedNotesTab = built;
      } else {
        this.dirtyTabs.add("notes");
      }
      return built;
    }
    return this.cachedNotesTab;
  }

  // --- Single-flight postState ---------------------------------------------
  private postStateInFlight: Promise<void> | undefined;
  private postQueued = false;
  private queuedCollapseAll = false;

  // --- statusPatch protocol (merged in place by media/sidebarPanel.js) ------
  private statusPatchTimer: ReturnType<typeof setTimeout> | undefined;
  private initialStateSent = false;
  private lastStaticJson = "";
  private lastActiveStatusJson: string | undefined;
  private lastLongChatStatusJson: string | undefined;
  private lastHerdrAvailable: boolean | undefined;
  private cachedProviderIcons:
    | { webview: vscode.Webview; value: ReturnType<typeof buildWebviewAgentIconMap> }
    | undefined;

  scheduleStatusPatch(delayMs = 50): void {
    if (!this.view) {
      return;
    }
    if (this.statusPatchTimer) {
      clearTimeout(this.statusPatchTimer);
    }
    this.statusPatchTimer = setTimeout(() => {
      this.statusPatchTimer = undefined;
      void this.postStatusPatch();
    }, delayMs);
  }

  /** Static payload pieces are per-view constants or change only with locale/settings. */
  private getProviderIcons(): ReturnType<typeof buildWebviewAgentIconMap> | undefined {
    const webview = this.view?.webview;
    if (!webview) {
      return undefined;
    }
    if (this.cachedProviderIcons && this.cachedProviderIcons.webview === webview) {
      return this.cachedProviderIcons.value;
    }
    const value = buildWebviewAgentIconMap(webview, this.deps.context.extensionUri);
    this.cachedProviderIcons = { webview, value };
    return value;
  }

  private resetWebviewStaticState(): void {
    this.initialStateSent = false;
    this.lastStaticJson = "";
    this.lastActiveStatusJson = undefined;
    this.lastLongChatStatusJson = undefined;
    this.lastHerdrAvailable = undefined;
    this.cachedProviderIcons = undefined;
  }

  /**
   * Lightweight runtime-status update: recomputes display details only for sessions the
   * last posted payload actually contains and posts {type:"statusPatch", ...} so the
   * webview merges fields in place instead of rebuilding every row.
   */
  private async postStatusPatch(): Promise<void> {
    if (!this.view) {
      return;
    }
    if (this.postStateInFlight) {
      // A full state rebuild is already in flight; retry shortly after it settles so we
      // never patch against a stale cached tab snapshot.
      this.scheduleStatusPatch(50);
      return;
    }
    if (!this.initialStateSent || !this.cachedSessionsTab || this.cachedGtdTab === undefined) {
      // The webview has no state to patch yet (fresh/reloaded view) — send a full state.
      this.markTabsDirty(["sessions", "gtd"]);
      void this.postState();
      return;
    }
    const herdrAvailableNow = Boolean(getHerdrSessionTracker()?.isDaemonAvailable());
    if (this.lastHerdrAvailable !== undefined && herdrAvailableNow !== this.lastHerdrAvailable) {
      this.markTabsDirty(["sessions", "gtd"]);
      void this.postState();
      return;
    }
    const measure = process.env.AGENT_RESUME_MEASURE_IPC === "1";
    const startedAt = measure ? Date.now() : 0;

    type PatchSessionEntry = {
      provider: string;
      id: string;
      runtimeStatus?: SidebarSessionDto["runtimeStatus"];
      label?: string;
      description?: string;
      tooltip?: string;
      gtdStatusLabel?: string;
      hasNote?: boolean;
      panelArchived?: boolean;
      canHandoff?: boolean;
    };
    const patchSessionsByKey = new Map<string, PatchSessionEntry>();
    const patchProjects: Array<{ key: string; activeState: SidebarProjectDto["activeState"] }> = [];
    const pendingSessionCommits: Array<() => void> = [];
    const pendingProjectCommits: Array<() => void> = [];
    let needsFullState = false;

    const considerSession = (dto: SidebarSessionDto, showProjectName: boolean): void => {
      if (needsFullState) {
        return;
      }
      const key = `${dto.provider}:${dto.id}`;
      const session = this.sessionCache.get(key);
      if (!session) {
        needsFullState = true;
        return;
      }
      const details = this.deps.tree.getSessionDisplayDetails(session);
      const label = showProjectName
        ? `${this.deps.tree.getProjectDisplayName(session.projectPath)} · ${details.label}`
        : details.label;
      const next = {
        runtimeStatus: serializeRuntimeStatus(details.runtimeStatus),
        label,
        description: details.description,
        tooltip: details.tooltip,
        gtdStatusLabel: details.gtdStatusLabel,
        hasNote: details.hasNote,
        canHandoff: isHandoffSourceProvider(session.provider) || session.provider === "chat",
        panelArchived: session.panelArchived ? true : undefined
      };
      // The webview merge keys sessions by provider:id and skips undefined fields, so:
      // - any field clearing to undefined must fall back to full state
      // - any label change must fall back to full state (recent rows carry a project
      //   prefix while project child rows do not, so a shared provider:id patch would
      //   overwrite one with the other)
      if (dto.label !== next.label) {
        needsFullState = true;
        return;
      }
      const entry: PatchSessionEntry = patchSessionsByKey.get(key) ?? {
        provider: dto.provider,
        id: dto.id
      };
      let changed = false;
      if (!sameRuntimeStatus(dto.runtimeStatus, next.runtimeStatus)) {
        if (next.runtimeStatus === undefined) {
          needsFullState = true;
          return;
        }
        entry.runtimeStatus = next.runtimeStatus;
        changed = true;
      }
      if (dto.description !== next.description) {
        if (next.description === undefined) {
          needsFullState = true;
          return;
        }
        entry.description = next.description;
        changed = true;
      }
      if (dto.tooltip !== next.tooltip) {
        if (next.tooltip === undefined) {
          needsFullState = true;
          return;
        }
        entry.tooltip = next.tooltip;
        changed = true;
      }
      if (dto.gtdStatusLabel !== next.gtdStatusLabel) {
        if (next.gtdStatusLabel === undefined) {
          needsFullState = true;
          return;
        }
        entry.gtdStatusLabel = next.gtdStatusLabel;
        changed = true;
      }
      if (dto.hasNote !== next.hasNote) {
        entry.hasNote = next.hasNote;
        changed = true;
      }
      if (Boolean(dto.panelArchived) !== Boolean(next.panelArchived)) {
        if (!next.panelArchived) {
          needsFullState = true;
          return;
        }
        entry.panelArchived = true;
        changed = true;
      }
      if (!changed) {
        return;
      }
      patchSessionsByKey.set(key, entry);
      // Defer baseline mutation until the whole walk succeeds without falling back to full state.
      pendingSessionCommits.push(() => {
        dto.runtimeStatus = next.runtimeStatus;
        dto.description = next.description;
        dto.tooltip = next.tooltip;
        dto.gtdStatusLabel = next.gtdStatusLabel;
        dto.hasNote = next.hasNote;
        dto.canHandoff = next.canHandoff;
        if (next.panelArchived) {
          dto.panelArchived = true;
        } else {
          delete dto.panelArchived;
        }
      });
    };

    const considerProject = (dto: SidebarProjectDto, patchable: boolean): void => {
      if (needsFullState) {
        return;
      }
      const meta = this.projectCache.get(dto.key);
      if (!meta) {
        needsFullState = true;
        return;
      }
      const next = this.deps.statusService?.getProjectHighestState(
        meta.projectPath,
        meta.candidatePaths
      );
      if (dto.activeState === next) {
        return;
      }
      if (!patchable || next === undefined) {
        needsFullState = true;
        return;
      }
      patchProjects.push({ key: dto.key, activeState: next });
      pendingProjectCommits.push(() => {
        dto.activeState = next;
      });
    };
    const walkProjectDto = (dto: SidebarProjectDto | undefined, patchable: boolean): void => {
      if (!dto) {
        return;
      }
      considerProject(dto, patchable);
      for (const child of dto.childProjects ?? []) {
        walkProjectDto(child, patchable);
      }
      for (const session of dto.sessions ?? []) {
        considerSession(session, false);
      }
    };
    const walkProjects = (list: SidebarProjectDto[] | undefined, patchable: boolean): void => {
      for (const dto of list ?? []) {
        walkProjectDto(dto, patchable);
      }
    };

    const tab = this.cachedSessionsTab;
    for (const dto of tab.recent?.items ?? []) {
      considerSession(dto, true);
    }
    walkProjects(tab.currentProjects, true);
    walkProjects(tab.favorites, true);
    walkProjects(tab.projects?.items, true);
    // Archived project rows do not render activeState; only walk their expanded sessions.
    for (const archivedProject of tab.archived?.projects ?? []) {
      for (const session of archivedProject.sessions ?? []) {
        considerSession(session, false);
      }
    }
    for (const dto of tab.archived?.sessions ?? []) {
      considerSession(dto, true);
    }
    if (!needsFullState) {
      for (const bucket of this.cachedGtdTab.buckets ?? []) {
        for (const item of bucket.items ?? []) {
          if (item.kind === "session") {
            considerSession(item.session, false);
          }
        }
      }
    }

    const patchSessions = [...patchSessionsByKey.values()];

    const summary = this.deps.statusService?.getSummary();
    const summaryJson = summary ? JSON.stringify(summary) : undefined;
    const activeStatusChanged = summaryJson !== this.lastActiveStatusJson;
    const longChatStatus = summarizeLongChatWorkers(getHerdrSessionTracker()?.getTerminals() ?? []);
    const longChatStatusJson = JSON.stringify(longChatStatus);
    const longChatStatusChanged = longChatStatusJson !== this.lastLongChatStatusJson;

    if (needsFullState) {
      this.markTabsDirty(["sessions", "gtd"]);
      void this.postState();
      return;
    }
    if (
      patchSessions.length === 0 &&
      patchProjects.length === 0 &&
      !activeStatusChanged &&
      !longChatStatusChanged
    ) {
      // Nothing visible actually changed — skip the IPC round-trip entirely.
      return;
    }

    // Commit cached baseline mutations only now that we are definitely sending the patch.
    for (const commit of pendingSessionCommits) {
      commit();
    }
    for (const commit of pendingProjectCommits) {
      commit();
    }

    if (activeStatusChanged && this.view) {
      if (summary && summary.attentionCount > 0) {
        this.view.badge = {
          value: summary.attentionCount,
          tooltip: t("status.badgeTooltip", summary.attentionCount)
        };
      } else {
        this.view.badge = undefined;
      }
    }

    const message = {
      type: "statusPatch",
      sessions: patchSessions,
      ...(activeStatusChanged ? { activeStatus: summary ? { summary } : null } : {}),
      ...(longChatStatusChanged ? { longChatStatus } : {}),
      ...(patchProjects.length > 0 ? { projects: patchProjects } : {})
    };
    this.lastActiveStatusJson = summaryJson;
    this.lastLongChatStatusJson = longChatStatusJson;
    await this.view.webview.postMessage(message);
    if (measure) {
      const elapsed = Date.now() - startedAt;
      console.log(
        `[arp-perf] statusPatch bytes=${JSON.stringify(message).length} sessions=${patchSessions.length} projects=${patchProjects.length} ms=${elapsed}`
      );
    }
  }

  async postState(extra?: { collapseAll?: boolean }): Promise<void> {
    if (this.postStateInFlight) {
      this.postQueued = true;
      if (extra?.collapseAll) {
        this.queuedCollapseAll = true;
      }
      return this.postStateInFlight;
    }
    let run: Promise<void> | undefined;
    run = Promise.resolve().then(async () => {
      try {
        await this.runPostState(extra);
        while (this.postQueued) {
          this.postQueued = false;
          const collapseAll = this.queuedCollapseAll;
          this.queuedCollapseAll = false;
          await this.runPostState(collapseAll ? { collapseAll: true } : undefined);
        }
      } finally {
        if (this.postStateInFlight === run) {
          this.postStateInFlight = undefined;
        }
      }
    });
    this.postStateInFlight = run;
    await run;
  }

  private async runPostState(extra?: { collapseAll?: boolean }): Promise<void> {
    if (!this.view) {
      return;
    }
    const measure = process.env.AGENT_RESUME_MEASURE_IPC === "1";
    const startedAt = measure ? Date.now() : 0;

    const [sessionsTab, gtdTab] = await Promise.all([
      this.getCachedSessionsTab(),
      this.getCachedGtdTab()
    ]);
    if (!this.view) {
      return;
    }
    const notesTab = this.getCachedNotesTab();
    this.pruneStaleCaches(sessionsTab, gtdTab, notesTab);

    // uiStrings/providerIcons/menuConfig only ship on the initial state for a view and
    // when locale/menu settings actually changed; the webview keeps the previous values
    // for omitted static fields (lastMenuConfig + Object.assign) and its reconciliation
    // signatures stay stable, so unchanged rows skip all rebuild work.
    const uiStrings = getSidebarPanelUiStrings();
    const providerIcons = this.getProviderIcons();
    const menuConfig = this.buildMenuConfig();
    const staticJson = JSON.stringify([uiStrings, menuConfig]);
    const includeStatics = !this.initialStateSent || staticJson !== this.lastStaticJson;
    this.lastStaticJson = staticJson;

    const tracker = getHerdrSessionTracker();
    const herdrAvailable = Boolean(tracker?.isDaemonAvailable());
    const longChatStatus = summarizeLongChatWorkers(tracker?.getTerminals() ?? []);
    const activeSummary = this.deps.statusService?.getSummary();
    if (activeSummary && activeSummary.attentionCount > 0) {
      this.view.badge = {
        value: activeSummary.attentionCount,
        tooltip: t("status.badgeTooltip", activeSummary.attentionCount)
      };
    } else {
      this.view.badge = undefined;
    }
    const mcpPromoDismissed = this.deps.context.globalState.get<boolean>(MCP_PROMO_DISMISSED_KEY, false);
    const showMcpPromo = !mcpPromoDismissed && getMcpStatusSummary().registeredClients.length === 0;
    const visibleWhatsNew =
      this.view.visible && this.webviewReadyReceived && this.pendingWhatsNew
        ? this.pendingWhatsNew
        : undefined;
    const message = {
      type: "state",
      activeTab: this.activeTab,
      sessionKindFilter: this.deps.tree.getSessionKindFilter(),
      collapseAll: Boolean(extra?.collapseAll),
      ...(includeStatics
        ? {
            uiStrings,
            menuConfig,
            providerMeta: buildWebviewProviderMeta(),
            ...(providerIcons ? { providerIcons } : {})
          }
        : {}),
      activeStatus: activeSummary
        ? { summary: activeSummary }
        : undefined,
      longChatStatus,
      currentProjectFilter: {
        enabled: this.deps.currentProjectFilter.isEnabled(),
        description: this.deps.currentProjectFilter.getDescriptionLabel() ?? ""
      },
      capabilities: {
        herdrAvailable,
        codexIdePanelEnabled: isCodexIdePanelResumeAvailable()
      },
      mcpPromo: {
        visible: showMcpPromo
      },
      whatsNew: visibleWhatsNew
        ? {
            id: visibleWhatsNew.id,
            version: visibleWhatsNew.notice.version,
            releases: visibleWhatsNew.notice.releases,
            ...(visibleWhatsNew.notice.herdr ? { herdr: visibleWhatsNew.notice.herdr } : {})
          }
        : null,
      sessionsTab,
      gtdTab,
      notesTab
    };
    this.lastActiveStatusJson = activeSummary ? JSON.stringify(activeSummary) : undefined;
    this.lastLongChatStatusJson = JSON.stringify(longChatStatus);
    this.lastHerdrAvailable = herdrAvailable;
    this.initialStateSent = true;
    await this.view.webview.postMessage(message);
    if (visibleWhatsNew && !visibleWhatsNew.shown) {
      visibleWhatsNew.shown = true;
      visibleWhatsNew.onShown?.();
    }
    if (measure) {
      const elapsed = Date.now() - startedAt;
      const bytes = JSON.stringify(message).length;
      console.log(`[arp-perf] state bytes=${bytes} statics=${includeStatics ? "included" : "omitted"} ms=${elapsed}`);
    }
  }

  /**
   * Drop entries from session/project/note/folder caches that are no longer referenced by
   * any of the three cached tabs so caches stay bounded and deleted records don't linger.
   */
  private pruneStaleCaches(
    sessionsTab: Awaited<ReturnType<SidebarWebviewProvider["buildSessionsTab"]>>,
    gtdTab: Awaited<ReturnType<SidebarWebviewProvider["buildGtdTab"]>>,
    notesTab: ReturnType<SidebarWebviewProvider["buildNotesTab"]>
  ): void {
    const liveSessionKeys = new Set<string>();
    const liveProjectKeys = new Set<string>();
    const liveNoteIds = new Set<string>();
    const liveFolderDirs = new Set<string>();

    const visitProject = (dto: SidebarProjectDto): void => {
      liveProjectKeys.add(dto.key);
      for (const s of dto.sessions ?? []) {
        liveSessionKeys.add(`${s.provider}:${s.id}`);
      }
      for (const child of dto.childProjects ?? []) {
        visitProject(child);
      }
    };

    for (const s of sessionsTab.recent?.items ?? []) {
      liveSessionKeys.add(`${s.provider}:${s.id}`);
    }
    for (const p of sessionsTab.currentProjects ?? []) visitProject(p);
    for (const p of sessionsTab.favorites ?? []) visitProject(p);
    for (const p of sessionsTab.projects?.items ?? []) visitProject(p);
    for (const p of sessionsTab.archived?.projects ?? []) visitProject(p);
    for (const s of sessionsTab.archived?.sessions ?? []) {
      liveSessionKeys.add(`${s.provider}:${s.id}`);
    }

    for (const bucket of gtdTab.buckets ?? []) {
      for (const item of bucket.items ?? []) {
        if (item.kind === "session") {
          liveSessionKeys.add(`${item.session.provider}:${item.session.id}`);
        } else if (item.kind === "note") {
          liveNoteIds.add(item.note.noteId);
        }
      }
    }

    const visitFolder = (folder: SidebarNoteFolderDto): void => {
      liveFolderDirs.add(folder.relDir);
      for (const note of folder.notes ?? []) liveNoteIds.add(note.noteId);
      for (const child of folder.folders ?? []) visitFolder(child);
    };
    const visitOwnerGroup = (group: { relDir?: string; notes?: SidebarNoteDto[]; folders?: SidebarNoteFolderDto[] }): void => {
      if (group.relDir) liveFolderDirs.add(group.relDir);
      for (const note of group.notes ?? []) liveNoteIds.add(note.noteId);
      for (const folder of group.folders ?? []) visitFolder(folder);
    };

    for (const note of notesTab.libraryNotes ?? []) liveNoteIds.add(note.noteId);
    for (const folder of notesTab.libraryFolders ?? []) visitFolder(folder);
    for (const grp of notesTab.projectGroups ?? []) visitOwnerGroup(grp);
    for (const grp of notesTab.sessionGroups ?? []) visitOwnerGroup(grp);
    for (const grp of notesTab.archived?.projects ?? []) visitOwnerGroup(grp);
    for (const grp of notesTab.archived?.sessions ?? []) visitOwnerGroup(grp);
    for (const folder of notesTab.archived?.folders ?? []) visitFolder(folder);
    for (const note of notesTab.archived?.notes ?? []) liveNoteIds.add(note.noteId);

    for (const key of this.sessionCache.keys()) {
      if (!liveSessionKeys.has(key)) this.sessionCache.delete(key);
    }
    for (const key of this.projectCache.keys()) {
      if (!liveProjectKeys.has(key)) this.projectCache.delete(key);
    }
    for (const key of this.noteCache.keys()) {
      if (!liveNoteIds.has(key)) this.noteCache.delete(key);
    }
    for (const key of this.noteFolderCache.keys()) {
      if (!liveFolderDirs.has(key)) this.noteFolderCache.delete(key);
    }
  }

  async refreshLocalizedUi(): Promise<void> {
    if (!this.view) {
      return;
    }
    this.markAllTabsDirty();
    await this.postState();
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.clearReadyWatchdog();
    this.disposeViewListeners();
    this.view = webviewView;
    this.markAllTabsDirty();
    this.resetWebviewStaticState();
    this.webviewReadyReceived = false;
    this.readyReloadAttempts = 0;
    webviewView.description = this.descriptionText;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.deps.context.extensionUri, "media"),
        vscode.Uri.joinPath(this.deps.context.extensionUri, "resources", "agents"),
        vscode.Uri.joinPath(this.deps.context.extensionUri, "node_modules", "marked", "lib"),
        vscode.Uri.joinPath(this.deps.context.extensionUri, "node_modules", "dompurify", "dist")
      ]
    };

    // Register message/lifecycle listeners before assigning HTML so an early "ready"
    // message from the webview cannot race ahead of subscription setup.
    this.viewDisposables.push(
      webviewView.webview.onDidReceiveMessage((message: WebviewIncomingMessage) => {
        void this.handleMessage(message).catch((error) => {
          console.error("[agent-resume] sidebar handleMessage failed:", error);
        });
      }),
      webviewView.onDidChangeVisibility(() => {
        if (webviewView.visible) {
          this.scheduleRefresh(10);
          if (!this.webviewReadyReceived) {
            this.scheduleReadyWatchdog(webviewView);
          }
        }
      }),
      webviewView.onDidDispose(() => {
        if (this.view === webviewView) {
          this.clearReadyWatchdog();
          this.disposeViewListeners();
          this.view = undefined;
          this.webviewReadyReceived = false;
          if (this.pendingPostTimer) {
            clearTimeout(this.pendingPostTimer);
            this.pendingPostTimer = undefined;
          }
          if (this.statusPatchTimer) {
            clearTimeout(this.statusPatchTimer);
            this.statusPatchTimer = undefined;
          }
        }
      })
    );

    webviewView.webview.html = this.buildHtml(webviewView.webview);
    this.scheduleRefresh(60);
    if (webviewView.visible) {
      this.scheduleReadyWatchdog(webviewView);
    }
  }

  private buildHtml(webview: vscode.Webview, cacheBust?: number): string {
    const extensionUri = this.deps.context.extensionUri;
    const htmlPath = path.join(extensionUri.fsPath, "media", "sidebarPanel.html");
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, "media", `sidebarPanel.css`)
    );
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, "media", `sidebarPanel.js`)
    );
    const markedUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, "node_modules", "marked", "lib", "marked.umd.js")
    );
    const purifyUri = webview.asWebviewUri(
      vscode.Uri.joinPath(extensionUri, "node_modules", "dompurify", "dist", "purify.min.js")
    );
    const nonce = createNonce();
    const versionQuery = `v=${WEBVIEW_ASSET_VERSION}${cacheBust ? `&r=${cacheBust}` : ""}`;
    return fs
      .readFileSync(htmlPath, "utf8")
      .replaceAll("{{cspSource}}", webview.cspSource)
      .replaceAll("{{nonce}}", nonce)
      .replaceAll("{{styleUri}}", `${styleUri.toString()}?${versionQuery}`)
      .replaceAll("{{markedUri}}", markedUri.toString())
      .replaceAll("{{purifyUri}}", purifyUri.toString())
      .replaceAll("{{scriptUri}}", `${scriptUri.toString()}?${versionQuery}`);
  }

  private async handleMessage(message: WebviewIncomingMessage): Promise<void> {
    if (!message || typeof message !== "object") {
      return;
    }

    switch (message.type) {
      case "ready":
        this.webviewReadyReceived = true;
        this.clearReadyWatchdog();
        this.resetWebviewStaticState();
        await this.postState();
        return;

      case "reloadWindow":
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
        return;

      case "setTab":
        if (isSidebarTabId(message.tab)) {
          this.activeTab = message.tab;
          this.markTabsDirty([message.tab]);
          await this.deps.context.workspaceState.update(ACTIVE_TAB_STORAGE_KEY, message.tab);
        }
        return;

      case "setSessionKindFilter":
        if (isSessionKindFilter(message.kind)) {
          this.deps.tree.setSessionKindFilter(message.kind);
          await this.deps.context.workspaceState.update(SESSION_KIND_FILTER_KEY, message.kind);
          await this.postState();
        }
        return;

      case "filterProjects": {
        const query = typeof message.query === "string" ? message.query : "";
        if (query === this.projectNameFilter) {
          return;
        }
        this.projectNameFilter = query;
        this.markTabsDirty(["sessions"]);
        await this.postState();
        return;
      }

      case "toggleProject": {
        const key = typeof message.projectKey === "string" ? message.projectKey : "";
        if (!key) {
          return;
        }
        const cached = this.projectCache.get(key);
        const hasChildProjects = Boolean(cached?.childProjects?.length);
        if (hasChildProjects) {
          if (message.expanded) {
            this.collapsedProjectParents.delete(key);
          } else {
            this.collapsedProjectParents.add(key);
          }
          await this.deps.context.workspaceState.update(
            COLLAPSED_PROJECT_PARENTS_KEY,
            [...this.collapsedProjectParents]
          );
        } else {
          if (message.expanded) {
            this.expandedProjects.add(key);
          } else {
            this.expandedProjects.delete(key);
          }
          await this.deps.context.workspaceState.update(EXPANDED_PROJECTS_KEY, [...this.expandedProjects]);
        }
        this.markTabsDirty(["sessions"]);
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
        this.markTabsDirty(["gtd"]);
        await this.postState();
        return;
      }

      case "clearGtdStatus":
        if (message.status === "done") {
          await vscode.commands.executeCommand("agentResume.clearDoneGtdStatus");
        }
        return;

      case "collapseAll":
        this.expandedProjects.clear();
        for (const [key, node] of this.projectCache.entries()) {
          if (Boolean(node.childProjects?.length)) {
            this.collapsedProjectParents.add(key);
          }
        }
        this.expandedGtdStatuses.clear();
        await Promise.all([
          this.deps.context.workspaceState.update(EXPANDED_PROJECTS_KEY, []),
          this.deps.context.workspaceState.update(
            COLLAPSED_PROJECT_PARENTS_KEY,
            [...this.collapsedProjectParents]
          ),
          this.deps.context.workspaceState.update(EXPANDED_GTD_KEY, [])
        ]);
        this.markTabsDirty(["sessions", "gtd"]);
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

      case "dismissWhatsNew":
        if (this.pendingWhatsNew) {
          this.pendingWhatsNew = undefined;
          await this.postState();
        }
        return;

      case "herdrRecommendAction": {
        if (!isHerdrRecommendationAction(message.action)) {
          return;
        }
        if (message.action !== "learnMore" && this.pendingWhatsNew) {
          this.pendingWhatsNew = undefined;
          await this.postState();
        }
        await runHerdrRecommendationAction(message.action, getHerdrSessionTracker());
        return;
      }

      case "openActiveSessions": {
        const filterState = isActiveRuntimeStateFilter(message.status) ? message.status : undefined;
        await this.deps.onOpenActiveSwitcher?.(filterState);
        return;
      }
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
        await this.deps.onNewAcpChat();
        return;
      case "openLongChat":
        await vscode.commands.executeCommand("agentResume.openLongChat");
        return;
      case "search":
        await vscode.commands.executeCommand("agentResume.search");
        return;
      case "openReport":
        await vscode.commands.executeCommand("agentResume.openReport");
        return;
      case "openSessionManager":
        await vscode.commands.executeCommand("agentResume.openSessionManager");
        return;
      case "refresh":
        await this.deps.onRefreshSessions();
        return;
      case "refreshNotes":
        await this.deps.onRefreshNotes();
        return;
      case "openSettings":
        await vscode.commands.executeCommand("agentResume.openSettings");
        return;
      case "openSupport":
        await vscode.commands.executeCommand("agentResume.support");
        return;
      case "openAcpSettings":
        await vscode.commands.executeCommand("agentResume.openAcpSettings");
        return;
      case "newNote":
        await vscode.commands.executeCommand("agentResume.newNote");
        return;
      case "newNoteFolder":
        await vscode.commands.executeCommand("agentResume.newNoteFolder");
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
      if (session.provider === "chat") {
        const record = await getAcpRecord(panelHomeFromConfig(), session.id);
        if (!record) {
          return;
        }
        await vscode.commands.executeCommand(`agentResume.handoffTo.${message.handoffTarget}`, {
          kind: "chat",
          record
        } satisfies AcpChatTreeNode);
        return;
      }
      await vscode.commands.executeCommand(`agentResume.handoffTo.${message.handoffTarget}`, node);
      return;
    }

    if (action === "sortProjectSessions" && isProjectSessionSortMode(message.sortMode)) {
      const sortCmd = sortCommandForMode(message.sortMode);
      await vscode.commands.executeCommand(sortCmd, node);
      return;
    }

    const commandMap: Record<string, string> = {
      openSession: "agentResume.openSession",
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

    if (action === "newChatSession") {
      await vscode.commands.executeCommand(
        "agentResume.newSession",
        projectNode,
        typeof message.acpProvider === "string" ? message.acpProvider : undefined
      );
      return;
    }

    const pluginAction = providerRegistry
      .newSessionPlugins()
      .find((plugin) => plugin.manifest.newSessionActionId === action);
    if (pluginAction) {
      await vscode.commands.executeCommand(`agentResume.${action}`, projectNode);
      return;
    }

    const commandMap: Record<string, string> = {
      favorite: "agentResume.favoriteProject",
      unfavorite: "agentResume.unfavoriteProject",
      setProjectAlias: "agentResume.setProjectAlias",
      openFolder: "agentResume.openFolder",
      openTerminal: "agentResume.openProjectTerminal",
      openProject: "agentResume.openProject",
      openInGhostty: "agentResume.openInGhostty",
      newChatSession: "agentResume.newSession",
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

  private async handleNoteAction(message: WebviewIncomingMessage): Promise<void> {
    const action = message.action;
    if (!action) {
      return;
    }

    const resolveDirectoryNode = (): NotesTreeNode | undefined => {
      if (message.relDir) {
        const cached = this.noteFolderCache.get(message.relDir);
        if (cached) {
          return cached;
        }
        const dirRecord: NoteDirectoryRecord | undefined = this.deps.notesStore
          .getAllDirectories()
          .find((d) => d.relDir === message.relDir);
        if (dirRecord) {
          if (!dirRecord.parentRelDir && dirRecord.scope === "project" && dirRecord.projectPath) {
            return {
              kind: "project",
              projectPath: dirRecord.projectPath,
              relDir: dirRecord.relDir,
              notes: [],
              folders: [],
              archived: dirRecord.archivedAtMs !== undefined
            };
          }
          if (
            !dirRecord.parentRelDir &&
            dirRecord.scope === "session" &&
            dirRecord.provider &&
            dirRecord.agentSessionId
          ) {
            return {
              kind: "session",
              provider: dirRecord.provider,
              sessionId: dirRecord.agentSessionId,
              projectPath: dirRecord.projectPath,
              relDir: dirRecord.relDir,
              notes: [],
              folders: [],
              archived: dirRecord.archivedAtMs !== undefined
            };
          }
          return {
            kind: "folder",
            dir: dirRecord,
            notes: [],
            folders: [],
            archived: dirRecord.archivedAtMs !== undefined
          };
        }
      }
      if (message.ownerKind === "libraryRoot") {
        return { kind: "libraryRoot", notes: [], folders: [] };
      }
      if (message.ownerKind === "project" && message.projectPath) {
        return {
          kind: "project",
          projectPath: message.projectPath,
          relDir: message.relDir ?? "",
          notes: [],
          folders: []
        };
      }
      if (message.ownerKind === "session" && message.provider && message.sessionId) {
        return {
          kind: "session",
          provider: message.provider,
          sessionId: message.sessionId,
          projectPath: message.projectPath,
          relDir: message.relDir ?? "",
          notes: [],
          folders: []
        };
      }
      return undefined;
    };

    if (action === "newNote" || action === "importNotes" || action === "newNoteFolder") {
      let node: NotesTreeNode | undefined = resolveDirectoryNode();
      if (!node && message.noteId) {
        const record =
          this.noteCache.get(message.noteId) ?? (await this.deps.notesStore.getNote(message.noteId));
        if (record) {
          node = { kind: "note", note: record };
        }
      }
      const cmd =
        action === "newNote"
          ? "agentResume.newNote"
          : action === "newNoteFolder"
            ? "agentResume.newNoteFolder"
            : "agentResume.importNotes";
      await vscode.commands.executeCommand(cmd, node);
      return;
    }

    if (
      action === "renameNoteFolder" ||
      action === "deleteNoteFolder" ||
      action === "archiveNoteFolder" ||
      action === "unarchiveNoteFolder"
    ) {
      const dirNode = resolveDirectoryNode();
      if (!dirNode) {
        return;
      }
      const dirCmdMap: Record<string, string> = {
        renameNoteFolder: "agentResume.renameNoteFolder",
        deleteNoteFolder: "agentResume.deleteNoteFolder",
        archiveNoteFolder: "agentResume.archiveNoteFolder",
        unarchiveNoteFolder: "agentResume.unarchiveNoteFolder"
      };
      await vscode.commands.executeCommand(dirCmdMap[action], dirNode);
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
    const node: NotesTreeNode = { kind: "note", note: record, archived: record.archivedAtMs !== undefined };

    const cmdMap: Record<string, string> = {
      openNote: "agentResume.openNote",
      setNoteGtdStatus: "agentResume.setNoteGtdStatus",
      renameNote: "agentResume.renameNote",
      moveNote: "agentResume.moveNote",
      archiveNote: "agentResume.archiveNote",
      unarchiveNote: "agentResume.unarchiveNote",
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
      runtimeStatus: serializeRuntimeStatus(details.runtimeStatus),
      canHandoff: isHandoffSourceProvider(session.provider) || session.provider === "chat",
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
        root.kind === "currentProjectRoot" ||
        root.kind === "favoritesRoot" ||
        root.kind === "projectsRoot" ||
        root.kind === "archivedRoot"
      ) {
        sectionOrder.push(root.kind);
      }
    }

    const projectQuery = this.projectNameFilter.trim();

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

    const serializeProjectNode = async (child: ProjectNode): Promise<SidebarProjectDto> => {
      const key = child.groupKey ?? projectTreeItemId(child.projectPath);
      this.projectCache.set(key, child);
      const hasChildProjects = Boolean(child.childProjects && child.childProjects.length > 0);
      const expanded = hasChildProjects
        ? !this.collapsedProjectParents.has(key)
        : this.expandedProjects.has(key);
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
      const childProjects = hasChildProjects
        ? await Promise.all(child.childProjects!.map((cp) => serializeProjectNode(cp)))
        : undefined;
      return {
        key,
        projectPath: child.projectPath,
        displayName: this.deps.tree.getProjectDisplayName(child.projectPath),
        sessionCount: child.sessionCount ?? child.sessions.length,
        favorited: Boolean(child.favorited),
        hasNote: this.deps.tree.hasProjectNote(child.projectPath),
        activeState: this.deps.statusService?.getProjectHighestState(
          child.projectPath,
          child.candidatePaths
        ),
        tooltip: this.deps.tree.getProjectTooltipText(child.projectPath),
        sortMode: getProjectSessionSortMode(this.deps.context, child.projectPath),
        expanded,
        sessions,
        ...(childProjects ? { childProjects } : {}),
        remaining: projectRemaining
      };
    };

    const buildProjects = async (
      rootKind: "currentProjectRoot" | "favoritesRoot" | "projectsRoot"
    ) => {
      const children = await this.deps.tree.getChildren({ kind: rootKind });
      const projectNodes: ProjectNode[] = [];
      let remaining = 0;
      for (const child of children) {
        if (child.kind === "showMoreProjects") {
          remaining = child.remaining;
          continue;
        }
        if (child.kind === "project") {
          projectNodes.push(child);
        }
      }
      const items = await Promise.all(projectNodes.map((child) => serializeProjectNode(child)));
      return { items, remaining };
    };

    const buildFilteredProjects = async (query: string) => {
      const pool = await this.deps.tree.getProjectSearchPool();
      const matches = filterProjectNames(query, pool, (node) => ({
        name: this.deps.tree.getProjectDisplayName(node.projectPath),
        projectPath: node.projectPath,
        sessionCount: node.sessionCount ?? node.sessions.length
      }));
      const items = await Promise.all(
        matches.slice(0, PROJECT_NAME_FILTER_LIMIT).map((child) => serializeProjectNode(child))
      );
      return { items, remaining: 0, filterText: query, totalMatches: matches.length };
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

    const [currentProjects, favorites, projects, archived] = await Promise.all([
      sectionOrder.includes("currentProjectRoot")
        ? buildProjects("currentProjectRoot")
        : Promise.resolve({ items: [] as SidebarProjectDto[], remaining: 0 }),
      buildProjects("favoritesRoot"),
      projectQuery ? buildFilteredProjects(projectQuery) : buildProjects("projectsRoot"),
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
      currentProjects: currentProjects.items,
      favorites: favorites.items,
      projects,
      archived
    };
  }

  private serializeNote(note: NoteRecord, archivedOverride?: boolean): SidebarNoteDto {
    this.noteCache.set(note.noteId, note);
    const isArchived = archivedOverride ?? note.archivedAtMs !== undefined;
    return {
      noteId: note.noteId,
      filename: note.filename,
      title: note.title ?? note.filename,
      scope: note.scope,
      relDir: note.relDir,
      ...(isArchived ? { archived: true } : {}),
      gtdStatusLabel: note.gtdStatus ? gtdStatusLabel(note.gtdStatus) : undefined,
      updatedLabel: relativeTime(note.updatedAtMs),
      tooltip: [note.title, note.relMdPath, note.contentPreview].filter(Boolean).join("\n"),
      isTodolist: note.filename === "todolist.md"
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
        const items: SidebarGtdItemDto[] = [];
        let remaining = 0;
        if (expanded && root.count > 0) {
          const children = await this.deps.gtdTree.getChildren(root);
          for (const child of children) {
            if (child.kind === "session") {
              items.push({ kind: "session", session: this.serializeSession(child.session, false) });
            } else if (child.kind === "note") {
              items.push({ kind: "note", note: this.serializeNote(child.note, false) });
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
    let libraryFolders: SidebarNoteFolderDto[] = [];

    const serializeNote = (note: NoteRecord, archivedOverride?: boolean): SidebarNoteDto =>
      this.serializeNote(note, archivedOverride);

    const serializeFolderTree = (
      folderNode: Extract<NotesTreeNode, { kind: "folder" }>
    ): SidebarNoteFolderDto => {
      const archived = Boolean(folderNode.archived);
      this.noteFolderCache.set(
        `${archived ? "archived:" : ""}${folderNode.dir.relDir}`,
        folderNode
      );
      this.noteFolderCache.set(folderNode.dir.relDir, folderNode);
      const children = this.deps.notesTree.getChildren(folderNode);
      const childFolders = children
        .filter((c): c is Extract<NotesTreeNode, { kind: "folder" }> => c.kind === "folder")
        .map(serializeFolderTree);
      const childNotes = children
        .filter((c): c is Extract<NotesTreeNode, { kind: "note" }> => c.kind === "note")
        .map((c) => serializeNote(c.note, archived));
      const totalCount =
        childNotes.length + childFolders.reduce((sum, f) => sum + Math.max(1, f.totalCount), 0);
      return {
        relDir: folderNode.dir.relDir,
        name: folderNode.dir.name,
        scope: folderNode.dir.scope,
        ...(archived ? { archived: true } : {}),
        folders: childFolders,
        notes: childNotes,
        totalCount: childNotes.length + childFolders.length > 0 ? totalCount : 0
      };
    };

    const serializeProjectNode = (n: Extract<NotesTreeNode, { kind: "project" }>) => {
      const archived = Boolean(n.archived);
      this.noteFolderCache.set(`${archived ? "archived:" : ""}${n.relDir}`, n);
      this.noteFolderCache.set(n.relDir, n);
      const children = this.deps.notesTree.getChildren(n);
      const folders = children
        .filter((c): c is Extract<NotesTreeNode, { kind: "folder" }> => c.kind === "folder")
        .map(serializeFolderTree);
      const notes = children
        .filter((c): c is Extract<NotesTreeNode, { kind: "note" }> => c.kind === "note")
        .map((c) => serializeNote(c.note, archived));
      return {
        relDir: n.relDir,
        projectPath: n.projectPath,
        displayName: this.deps.tree.getProjectDisplayName(n.projectPath),
        ...(archived ? { archived: true } : {}),
        folders,
        notes
      };
    };

    const serializeSessionNode = (n: Extract<NotesTreeNode, { kind: "session" }>) => {
      const archived = Boolean(n.archived);
      this.noteFolderCache.set(`${archived ? "archived:" : ""}${n.relDir}`, n);
      this.noteFolderCache.set(n.relDir, n);
      const children = this.deps.notesTree.getChildren(n);
      const folders = children
        .filter((c): c is Extract<NotesTreeNode, { kind: "folder" }> => c.kind === "folder")
        .map(serializeFolderTree);
      const notes = children
        .filter((c): c is Extract<NotesTreeNode, { kind: "note" }> => c.kind === "note")
        .map((c) => serializeNote(c.note, archived));
      const projectName = n.projectPath ? this.deps.tree.getProjectDisplayName(n.projectPath) : undefined;
      return {
        relDir: n.relDir,
        provider: n.provider,
        sessionId: n.sessionId,
        projectPath: n.projectPath,
        title: n.title || n.sessionId,
        subtitle: [n.provider, projectName].filter(Boolean).join(" · "),
        orphaned: !n.title,
        ...(archived ? { archived: true } : {}),
        folders,
        notes
      };
    };

    let hasLibraryRoot = false;
    let hasArchivedRoot = false;
    for (const root of roots) {
      if (root.kind === "empty") {
        emptyKind = "empty";
      } else if (root.kind === "filterEmpty") {
        emptyKind = "filterEmpty";
      } else if (root.kind === "libraryRoot") {
        hasLibraryRoot = true;
        const children = this.deps.notesTree.getChildren(root);
        libraryFolders = children
          .filter((c): c is Extract<NotesTreeNode, { kind: "folder" }> => c.kind === "folder")
          .map(serializeFolderTree);
        libraryNotes = children
          .filter((c): c is Extract<NotesTreeNode, { kind: "note" }> => c.kind === "note")
          .map((c) => serializeNote(c.note, false));
      } else if (root.kind === "archivedRoot") {
        hasArchivedRoot = true;
      }
    }

    const projectGroups = emptyKind
      ? []
      : this.deps.notesTree
          .getChildren({ kind: "projectsRoot" })
          .filter((n): n is Extract<NotesTreeNode, { kind: "project" }> => n.kind === "project")
          .map(serializeProjectNode);

    const sessionGroups = emptyKind
      ? []
      : this.deps.notesTree
          .getChildren({ kind: "sessionsRoot" })
          .filter((n): n is Extract<NotesTreeNode, { kind: "session" }> => n.kind === "session")
          .map(serializeSessionNode);

    const archivedChildren =
      emptyKind || !hasArchivedRoot
        ? []
        : this.deps.notesTree.getChildren({ kind: "archivedRoot", totalCount: 0 });
    const archived = {
      projects: archivedChildren
        .filter((n): n is Extract<NotesTreeNode, { kind: "project" }> => n.kind === "project")
        .map(serializeProjectNode),
      sessions: archivedChildren
        .filter((n): n is Extract<NotesTreeNode, { kind: "session" }> => n.kind === "session")
        .map(serializeSessionNode),
      folders: archivedChildren
        .filter((n): n is Extract<NotesTreeNode, { kind: "folder" }> => n.kind === "folder")
        .map(serializeFolderTree),
      notes: archivedChildren
        .filter((n): n is Extract<NotesTreeNode, { kind: "note" }> => n.kind === "note")
        .map((n) => serializeNote(n.note, true)),
      totalCount: archivedChildren.length
    };

    return {
      filterText,
      emptyKind,
      hasLibraryRoot,
      libraryNotes,
      libraryFolders,
      projectGroups,
      sessionGroups,
      archived
    };
  }

  private buildMenuConfig() {
    const config = vscode.workspace.getConfiguration("agentResume");
    const projectSettings = loadProjectMenuSettings(config);
    const sessionSettings = loadSessionMenuSettings(config);
    return {
      project: {
        actions: projectSettings,
        labels: getProjectMenuActionLabels()
      },
      session: {
        actions: sessionSettings,
        labels: getSessionMenuActionLabels()
      },
      handoffCliTargets: getCliHandoffTargets().map((provider) => ({
        provider,
        label: getHandoffTargetLabel(provider)
      })),
      handoffAcpTargets: getAcpHandoffTargets().map((provider) => ({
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

  // postState/runPostState live above (single-flight, with per-tab payload caching).
}

function sameRuntimeStatus(
  a?: SidebarSessionDto["runtimeStatus"],
  b?: SidebarSessionDto["runtimeStatus"]
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    a.source === b.source &&
    a.state === b.state &&
    a.inactiveKind === b.inactiveKind &&
    a.detail === b.detail &&
    a.progress === b.progress
  );
}

function serializeRuntimeStatus(
  status?: SessionRuntimeStatus
): SidebarSessionDto["runtimeStatus"] {
  if (!status) {
    return undefined;
  }
  const inactiveKind =
    status.state === "inactive" && status.sourceMeta.source === "herdr"
      ? status.sourceMeta.kind === "unlinked"
        ? "unlinked"
        : "recorded"
      : undefined;
  return {
    source: status.source,
    state: status.state,
    ...(inactiveKind ? { inactiveKind } : {}),
    ...(status.detail ? { detail: status.detail } : {}),
    ...(status.progress ? { progress: formatProgressText(status.progress) } : {})
  };
}

function isActiveRuntimeStateFilter(value: unknown): value is ActiveSessionRuntimeState {
  return (
    value === "needs_input" ||
    value === "error" ||
    value === "working" ||
    value === "done" ||
    value === "idle"
  );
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
  return value === "sessions" || value === "gtd" || value === "notes";
}

function summarizeLongChatWorkers(
  terminals: ReturnType<NonNullable<ReturnType<typeof getHerdrSessionTracker>>["getTerminals"]>
): { working: number; attention: number; total: number } {
  let working = 0;
  let attention = 0;
  let total = 0;
  for (const terminal of terminals) {
    if (!terminal.labels?.[DISPATCH_LABEL_CHAT]) {
      continue;
    }
    total += 1;
    const status = mapDispatchStatus(terminal);
    if (status === "working") {
      working += 1;
    } else if (status === "blocked" || status === "error") {
      attention += 1;
    }
  }
  return { working, attention, total };
}

function isSessionKindFilter(value: unknown): value is SessionKindFilter {
  return value === "all" || value === "cli" || value === "acp";
}

function isSectionKind(value: unknown): value is SectionKind {
  return (
    value === "recentRoot" ||
    value === "currentProjectRoot" ||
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
