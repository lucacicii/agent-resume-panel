import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { providerRegistry, resolvePluginSettings, runSqliteReadOnlyJson, setProjectAliasInCatalog, setProjectPinnedInCatalog } from "@agent-resume/core/extension";
import { AcpChatManager, refreshAcpChatPanels } from "./acp/acpChatManager";
import { closeAllDispatchBridges } from "./dispatch/dispatchBridge";
import { disposeSharedPipelineWatcher, getSharedPipelineWatcher } from "./dispatch/pipelineWatcher";
import { AcpChatTreeProvider } from "./acp/acpChatTree";
import {
  createAcpChatSession,
  findOrCreateLongChatSession,
  longChatWorkspacePath,
  panelHomeFromConfig,
  pickAcpAgentProvider
} from "./acp/newSession";
import {
  acpStoreSelfWriteRemainingMs,
  findAcpRecordByNativeSession,
  getAcpRecord,
  getAcpRecordByIdOrSessionId,
  loadAcpRecords
} from "./acp/store";
import { AcpAgentProvider, AcpSessionRecord } from "./acp/types";
import {
  archiveProjectInCatalog,
  archiveSessionsInCatalog,
  loadCatalogSettings,
  queryRecentSessionsPage,
  querySessionsByExactTitle,
  querySessionsByKeys,
  queryVisibleSessionCount,
  renameSessionWithCatalog,
  resetSessionTitleWithCatalog,
  resolveSessionById,
  syncCatalog,
  unarchiveProjectInCatalog,
  unarchiveSessionsInCatalog
} from "./catalog";

import { AgentProvider, AgentSession, HistoryLoadOptions } from "./history";
import { loadRenameHomes } from "./history/rename/homes";
import { basenameOrPath, compactPath } from "./history/pathUtils";
import { t } from "./i18n";
import { openSupportPanel } from "./support/supportPanel";
import { deliverNoteToSession } from "./notes/noteDelivery";
import {
  buildTerminalSelectionText,
  editorSelectionParts,
  formatEditorSelection,
  resolveEditorFromArg,
  sendEditorSelectionToSession,
  sendTerminalSelectionToSession,
  terminalProjectPath
} from "./session/selectionDelivery";
import { readTerminalText } from "./terminal/terminalInput";
import { registerLocalizedUiRefreshTargets, refreshAllLocalizedUi } from "./i18n/refresh";
import { truncateText } from "./util/dialogText";
import { agentIconPath } from "./icons/agentIcons";
import { openCodexAppProject } from "./terminal/codexApp";
import { openInGhostty, openProjectInGhostty } from "./terminal/ghosttyTerminal";
import {
  agentTerminalNewSessionAction,
  editorWebviewTerminalHost,
  TERMINAL_PANEL_VIEW_ID,
  terminalPanelViewProvider
} from "./terminal/terminalPanelView";
import {
  extractHerdrTitleLookupKey,
  resolveHerdrTerminalSessionRef,
  type TerminalSessionRef
} from "./terminal/terminalSessionRef";
import { resumeTerminalSetting } from "./terminal/terminalLocation";
import { HerdrSessionTracker } from "./herdr/herdrSessionTracker";
import {
  installHerdrCoreInTerminal,
  maybeRecommendHerdrBridge,
  promptInstallHerdrCore
} from "./herdr/herdrPrompts";
import { createRunningSessionLookup } from "./herdr/runningSession";
import { AcpStatusTracker, setActiveAcpStatusTracker } from "./status/acpStatusTracker";
import { SessionStatusService } from "./status/sessionStatusService";
import { StatusBarMonitor } from "./status/statusBarMonitor";
import type { ActiveSessionEntry } from "./status/types";
import {
  canHostBuiltInHerdrTerminal,
  closeBuiltInHerdrTerminal,
  disposeBuiltInHerdrTerminals,
  focusBuiltInHerdrTerminal,
  getActiveBuiltInHerdrTerminal,
  getHerdrSessionTracker,
  getOpenBuiltInHerdrTerminals,
  hasBuiltInHerdrTerminal,
  HERDR_WEBVIEW_VIEW_TYPE,
  linkHerdrTerminal,
  linkSessionToTerminalByAddress,
  openBuiltInHerdrTerminal,
  openHerdrResume,
  prefillBuiltInHerdrTerminal,
  restoreBuiltInHerdrTerminals,
  restoreBuiltInHerdrTerminalsForHost,
  restoreHerdrWebviewTerminalPanel,
  revealHerdrTerminal,
  revealHerdrTerminalByAddress,
  setHerdrExtensionContext,
  setHerdrSessionTracker,
  setHerdrTerminalWorkspaceState,
  unlinkHerdrTerminal,
  unlinkSessionFromTerminalByAddress
} from "./terminal/herdrTerminal";
import {
  onDidChangeHerdrWindowsEmitter,
  onDidInputHerdrTerminalEmitter
} from "./terminal/herdrWindowEvents";

import type { HerdrLinkOutcome, HerdrUnlinkOutcome } from "./terminal/herdrTerminal";
import { consumePendingResumeForWorkspace, storePendingResume } from "./terminal/pendingResume";
import {
  consumePendingTerminalTransfer,
  discardPendingTerminalTransfer,
  hasPendingTerminalTransferForWindow,
  storePendingTerminalTransfer,
  watchTerminalTransferAck
} from "./terminal/terminalTransfer";
import {
  explicitTerminalTransferGroupKey,
  resolveTerminalProjectGroup
} from "./terminal/terminalProjectGroup";
import { openClaudeCodePanelResumeFlow, shouldResumeClaudeInPanel } from "./terminal/claudeCodePanel";
import {
  applyCodexIdePanelContext,
  openCodexIdePanelResumeFlow,
  shouldResumeCodexInIdePanel
} from "./terminal/codexIdePanel";
import {
  buildResumeCommand,
  openCodexAppResumeTerminal,
  openNewSessionTerminal,
  openSessionResume
} from "./terminal/resumeTerminal";
import { repairOmpSessionBeforeResume } from "./terminal/ompSessionRepair";
import {
  addFavoriteProject,
  loadFavoriteProjects,
  removeFavoriteProject
} from "./favorites/projectFavorites";
import { ProjectAliasStore } from "./projects/projectAliasStore";
import { GtdStatus, GTD_STATUSES } from "./catalog/gtd";
import { GtdTreeProvider, gtdStatusLabel } from "./gtd/gtdTree";
import { SessionGtdStore } from "./gtd/sessionGtdStore";
import {
  archiveNoteCommand,
  archiveNoteFolderCommand,
  clearNotesFilterCommand,
  copyNotePathCommand,
  deleteNoteCommand,
  deleteNoteFolderCommand,
  deleteProjectNoteCommand,
  deleteSessionNoteCommand,
  filterNotesCommand,
  importNotesCommand,
  insertNoteImageCommand,
  moveNoteCommand,
  newNoteFolderCommand,
  newNoteFromNotesViewCommand,
  newProjectNoteCommand,
  newSessionNoteCommand,
  openNoteCommand,
  openNotesFolderCommand,
  openProjectNoteCommand,
  openSessionNoteCommand,
  renameNoteCommand,
  renameNoteFolderCommand,
  revealNoteInOsCommand,
  setNoteGtdStatusCommand,
  unarchiveNoteCommand,
  unarchiveNoteFolderCommand
} from "./notes/noteCommands";
import { ensureCatalogSchema } from "./catalog/db";
import { NotesStore } from "./notes/notesStore";
import { NotesTreeProvider } from "./notes/notesTree";
import { notesRoot } from "./notes/notesPaths";
import {
  getProjectSessionSortMode,
  ProjectSessionSortMode,
  setProjectSessionSortMode
} from "./tree/projectSessionSort";
import { CurrentProjectFilterController } from "./filter/currentProjectFilter";
import { getLlmConfig, isOutputLanguageFollowingUi } from "./llm/config";
import { BackgroundAutoRenameController } from "./llm/backgroundAutoRename";
import { migrateSummariesFromGlobalState } from "./llm/summaryMigration";
import { executeHandoffCommand } from "./handoff/handoffCommand";
import { getCliHandoffTargets } from "./handoff/targets";
import { handoffCommandId } from "./menu/handoffMenu";

import { runAutoRename } from "./preview/sessionAssistActions";
import {
  openSessionManagerPanel,
  refreshSessionManagerPanel,
  restoreSessionManagerPanel
} from "./manager/sessionManagerPanel";
import {
  openSessionPreviewPanel,
  refreshSessionPreviewPanel,
  restoreSessionPreviewPanel
} from "./preview/sessionPreviewPanel";
import { openReportPanel, refreshReportPanel, restoreReportPanel } from "./report/reportPanel";
import {
  notifySearchPanelIndexUpdated,
  refreshSessionSearchPanel,
  restoreSearchSessionsPanel,
  searchAndOpenSessions
} from "./search/sessionSearch";
import { scheduleUnifiedSearchIndexSync } from "./search/unifiedSearch";
import {
  openSettingsPanel,
  openSettingsPanelToAcp,
  openSettingsPanelToMcp,
  openSettingsPanelToPlugins,
  openSettingsPanelToProjectMenu,
  openSettingsPanelToSessionMenu,
  refreshSettingsPanel,
  restoreSettingsPanel
} from "./settings/settingsPanel";
import { loadSectionOrder } from "./tree/sectionOrder";
import {
  handleQuickSwitchPickTarget,
  handleQuickSwitchPreview,
  handleQuickSwitchToggleScope,
  quickSwitchSession,
  resumeRecentSession
} from "./quickSwitch/quickSwitch";
import { projectUri, sessionQuickPickLabel, SessionTreeProvider } from "./tree/sessionTree";
import { PANEL_DOC_ISSUES, PANEL_DOC_README } from "./constants/docLinks";
import { configureMcpCommand, syncBundledMcpIfInstalled } from "./mcp/configureMcpCommand";
import { configureRecallHookCommand, syncBundledHookIfInstalled } from "./hooks/configureRecallHookCommand";
import { SidebarWebviewProvider } from "./sidebar/sidebarWebviewProvider";
import { ExtensionPluginHost } from "./plugins/pluginHost";
import { checkPluginsCommand, setPluginHealthHost } from "./plugins/pluginHealth";
import { syncPanelPluginSettings } from "./settings/panelSettingsFile";
import { promptReloadIfContributionsStale } from "./upgrade/contributionSync";
import { loadCurrentWhatsNewNotice, loadUpdateNotice, markWhatsNewShown } from "./upgrade/whatsNew";

type NewSessionTarget = AgentProvider | "acp" | "codexApp" | "ghostty";
type EditorNewSessionProvider = AgentProvider | "acp" | `acp:${AcpAgentProvider}`;

function resolveEditorNewSessionProvider(value: string | undefined): EditorNewSessionProvider {
  const fallback = providerRegistry.defaultNewSessionProviderId() as EditorNewSessionProvider;
  if (!value || value === "chat") {
    return fallback;
  }
  if (isAcpEditorProvider(value as EditorNewSessionProvider)) {
    return value as EditorNewSessionProvider;
  }
  const plugin = providerRegistry.get(value);
  return plugin?.manifest.capabilities.newSession ? (value as EditorNewSessionProvider) : fallback;
}

function isAcpEditorProvider(
  provider: EditorNewSessionProvider
): provider is "acp" | `acp:${AcpAgentProvider}` {
  return provider === "acp" || provider.startsWith("acp:");
}

function isValidAcpProvider(value: string): value is AcpAgentProvider {
  return Boolean(providerRegistry.get(value)?.manifest.acp);
}

let extensionContext: vscode.ExtensionContext | undefined;
let projectAliasStore: ProjectAliasStore | undefined;
let sessionGtdStore: SessionGtdStore | undefined;
let notesStore: NotesStore | undefined;
let gtdTree: GtdTreeProvider | undefined;
let notesTree: NotesTreeProvider | undefined;
let recentApiSessions: AgentSession[] = [];
let onDidChangeSessionsEmitter: vscode.EventEmitter<void> | undefined;
let backgroundAutoRename: BackgroundAutoRenameController | undefined;
let activeSessionStatusService: SessionStatusService | undefined;
let lastCatalogArchiveSignature: string | undefined;
let lastCatalogSelfSyncAt = 0;
let catalogSelfSyncInFlight = 0;

async function readCatalogArchiveSignature(dbPath: string): Promise<string | undefined> {
  if (!fs.existsSync(dbPath)) {
    return undefined;
  }
  try {
    const [sessionRows, projectRows] = await Promise.all([
      runSqliteReadOnlyJson<{ c: number; maxMs: number; sumRow: number }>(
        dbPath,
        `SELECT COUNT(*) AS c, COALESCE(MAX(panel_archived_at_ms), 0) AS maxMs, COALESCE(TOTAL(rowid), 0) AS sumRow
         FROM sessions WHERE hidden = 1;`
      ),
      runSqliteReadOnlyJson<{ c: number; maxMs: number; sumRow: number }>(
        dbPath,
        `SELECT COUNT(*) AS c, COALESCE(MAX(archived_at_ms), 0) AS maxMs, COALESCE(TOTAL(rowid), 0) AS sumRow
         FROM projects WHERE hidden = 1;`
      )
    ]);
    const s = sessionRows[0] ?? { c: 0, maxMs: 0, sumRow: 0 };
    const p = projectRows[0] ?? { c: 0, maxMs: 0, sumRow: 0 };
    return `${s.c}:${s.maxMs}:${s.sumRow}|${p.c}:${p.maxMs}:${p.sumRow}`;
  } catch {
    return undefined;
  }
}

export interface AgentResumeSessionSummary {
  provider: AgentProvider;
  id: string;
  title: string;
  projectPath: string;
  summary?: string;
  updatedAt: number;
}

export interface AgentResumeTerminalQuery {
  provider?: string;
  sessionId?: string;
  cwd?: string;
  title?: string;
  updatedNearMs?: number;
}

export interface AgentResumeHerdrWindowState {
  open: string[];
  active?: string;
}

export interface AgentResumeHerdrTerminalInput {
  address: string;
  data: string;
}

export interface AgentResumeBuiltInHerdrOpenOptions {
  mode?: "native" | "webview";
  location?: "panel" | "editorBeside";
  title?: string;
  preserveFocus?: boolean;
}

export type AgentResumeBuiltInHerdrOpenResult =
  | { status: "opened"; hostKind: "native" | "webview" }
  | { status: "focused"; hostKind: "native" | "webview" }
  | { status: "unhandled"; reason: string };

export interface AgentResumeBuiltInWindowHostApi {
  readonly version: 1;
  readonly onDidChangeWindows: vscode.Event<AgentResumeHerdrWindowState>;
  readonly onDidInputTerminal: vscode.Event<AgentResumeHerdrTerminalInput>;
  canHostHerdrTerminal(address: string): boolean;
  openHerdrTerminalBuiltIn(
    address: string,
    options?: AgentResumeBuiltInHerdrOpenOptions
  ): Promise<AgentResumeBuiltInHerdrOpenResult>;
  focusHerdrTerminal(address: string): boolean;
  hasHerdrTerminal(address: string): boolean;
  getActiveHerdrTerminal(): string | undefined;
  getOpenHerdrTerminals(): string[];
  prefillHerdrTerminal(address: string, text: string): Promise<boolean>;
  restoreHerdrTerminals(
    addresses: string[],
    options?: { mode?: "native" | "webview"; location?: "panel" | "editorBeside" }
  ): Promise<void>;
  closeHerdrTerminal(address: string): boolean;
}

export interface AgentResumePanelApi {
  readonly version: 1;
  readonly onDidChangeSessions: vscode.Event<void>;
  readonly windowHost: AgentResumeBuiltInWindowHostApi;
  listSessions(): AgentResumeSessionSummary[];
  findSessionForTerminal(query: AgentResumeTerminalQuery): AgentResumeSessionSummary | undefined;
  linkSessionToTerminal(
    session: { provider: AgentProvider; id: string },
    address: string
  ): Promise<HerdrLinkOutcome>;
  unlinkSessionFromTerminal(
    session: { provider: AgentProvider; id: string },
    address: string
  ): Promise<HerdrUnlinkOutcome>;
  focusOpenHerdrTerminal(address: string): boolean;
}

function normalizePathForMatch(dir?: string): string {
  if (!dir) {
    return "";
  }
  const trimmed = dir.trim();
  if (!trimmed) {
    return "";
  }
  try {
    return fs.realpathSync(trimmed);
  } catch {
    return path.resolve(trimmed);
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<AgentResumePanelApi> {
  extensionContext = context;
  const terminalCloseShortcutNoticeKey = "agentResume.cmdWCloseSessionNoticeShown";
  let terminalCloseShortcutNoticeShown = context.globalState.get<boolean>(
    terminalCloseShortcutNoticeKey,
    false
  );
  const pluginHost = new ExtensionPluginHost(panelHomeFromConfig());
  context.subscriptions.push(pluginHost);
  await pluginHost.initialize();
  setPluginHealthHost(pluginHost);
  void syncPanelPluginSettings().catch(() => undefined);
  const reloadPrompt = promptReloadIfContributionsStale(context);
  syncBundledMcpIfInstalled(context);
  syncBundledHookIfInstalled(context);
  const tree = new SessionTreeProvider(context.extensionUri);
  const acpTree = new AcpChatTreeProvider(context.extensionUri);
  const catalogDbPath = loadCatalogSettings().dbPath;
  projectAliasStore = new ProjectAliasStore(catalogDbPath);
  sessionGtdStore = new SessionGtdStore(catalogDbPath);
  notesStore = new NotesStore(catalogDbPath, panelHomeFromConfig(), ensureCatalogSchema);
  gtdTree = new GtdTreeProvider(sessionGtdStore, notesStore);
  notesTree = new NotesTreeProvider(notesStore);
  const refreshAfterAcpChange = async (): Promise<void> => {
    await refreshAcpChats(acpTree, false);
    tree.refresh();
    gtdTree?.refresh();
    backgroundAutoRename?.scheduleScan(loadCatalogSettings().dbPath);
  };
  const acpStatusTracker = new AcpStatusTracker();
  setActiveAcpStatusTracker(acpStatusTracker);
  const pipelineWatcher = getSharedPipelineWatcher();
  pipelineWatcher.start(panelHomeFromConfig());
  context.subscriptions.push({
    dispose: () => {
      disposeSharedPipelineWatcher();
      void closeAllDispatchBridges();
    }
  });
  const acpChatManager = new AcpChatManager(
    context,
    refreshAfterAcpChange,
    acpStatusTracker,
    pipelineWatcher
  );
  backgroundAutoRename = new BackgroundAutoRenameController({
    context,
    refreshCatalog: () => {
      void refresh(tree, false);
    },
    onSessionRenamed: () => {
      void refreshAcpChats(acpTree, false);
      void acpChatManager.refreshExternalStore();
      tree.refresh();
      gtdTree?.refresh();
      onDidChangeSessionsEmitter?.fire();
    }
  });
  let acpStoreWatcher: vscode.Disposable | undefined;
  let acpStoreWatcherHome: string | undefined;
  let acpStoreRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshAcpStoreFromDisk = () => {
    if (acpStoreRefreshTimer) {
      clearTimeout(acpStoreRefreshTimer);
    }
    acpStoreRefreshTimer = setTimeout(() => {
      acpStoreRefreshTimer = undefined;
      // Defer cascades triggered during our own appendAcpMessage/updateAcpRecord writes
      // until the self-write window expires so concurrent external writes are never dropped.
      const remainingMs = acpStoreSelfWriteRemainingMs();
      if (remainingMs > 0) {
        acpStoreRefreshTimer = setTimeout(() => {
          acpStoreRefreshTimer = undefined;
          refreshAcpStoreFromDisk();
        }, remainingMs + 50);
        return;
      }
      void refreshAfterAcpChange();
      void acpChatManager.refreshExternalStore();
    }, 200);
  };
  const replaceAcpStoreWatcher = () => {
    const panelHome = panelHomeFromConfig();
    if (acpStoreWatcher && acpStoreWatcherHome === panelHome) {
      return;
    }
    acpStoreWatcher?.dispose();
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(path.join(panelHome, "acp")), "**/*.jsonl")
    );
    acpStoreWatcher = vscode.Disposable.from(
      watcher,
      watcher.onDidCreate(refreshAcpStoreFromDisk),
      watcher.onDidChange(refreshAcpStoreFromDisk),
      watcher.onDidDelete(refreshAcpStoreFromDisk)
    );
    acpStoreWatcherHome = panelHome;
  };
  replaceAcpStoreWatcher();
  let catalogDbWatcher: vscode.Disposable | undefined;
  let catalogDbWatcherPath: string | undefined;
  let catalogDbRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const checkCatalogDbExternalChange = () => {
    if (catalogDbRefreshTimer) {
      clearTimeout(catalogDbRefreshTimer);
    }
    catalogDbRefreshTimer = setTimeout(() => {
      catalogDbRefreshTimer = undefined;
      void (async () => {
        // Defer bursts caused by our own syncCatalog() WAL writes until the sync finishes
        // and the self-write window expires rather than dropping concurrent external changes.
        const remainingMs =
          catalogSelfSyncInFlight > 0 ? 500 : 1500 - (Date.now() - lastCatalogSelfSyncAt);
        if (remainingMs > 0) {
          catalogDbRefreshTimer = setTimeout(() => {
            catalogDbRefreshTimer = undefined;
            checkCatalogDbExternalChange();
          }, remainingMs + 50);
          return;
        }
        const currentDbPath = loadCatalogSettings().dbPath;
        const nextSignature = await readCatalogArchiveSignature(currentDbPath);
        if (!nextSignature || nextSignature === lastCatalogArchiveSignature) {
          return;
        }
        lastCatalogArchiveSignature = nextSignature;
        await refresh(tree, false);
        await Promise.all([refreshSessionSearchPanel(), refreshSessionManagerPanel()]);
      })();
    }, 350);
  };
  const replaceCatalogDbWatcher = () => {
    const currentDbPath = loadCatalogSettings().dbPath;
    if (catalogDbWatcher && catalogDbWatcherPath === currentDbPath) {
      return;
    }
    catalogDbWatcher?.dispose();
    const dbDir = path.dirname(currentDbPath);
    const dbBase = path.basename(currentDbPath);
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(dbDir), `{${dbBase},${dbBase}-wal}`)
    );
    catalogDbWatcher = vscode.Disposable.from(
      watcher,
      watcher.onDidCreate(checkCatalogDbExternalChange),
      watcher.onDidChange(checkCatalogDbExternalChange),
      watcher.onDidDelete(checkCatalogDbExternalChange)
    );
    catalogDbWatcherPath = currentDbPath;
  };
  replaceCatalogDbWatcher();
  // Coalescing schedulers: watcher/config bursts collapse into one reload/refresh instead
  // of a storm of full catalog syncs.
  let notesFsChangeTimer: ReturnType<typeof setTimeout> | undefined;
  let notesReloadInFlight: Promise<void> | undefined;
  let notesReloadQueued = false;
  let notesReloadAnySucceeded = false;
  const runNotesReload = (): void => {
    if (!notesStore || notesReloadInFlight) {
      notesReloadQueued = notesReloadQueued || Boolean(notesReloadInFlight);
      return;
    }
    let succeeded = false;
    notesReloadInFlight = notesStore
      .reload()
      .then(() => {
        succeeded = true;
        notesReloadAnySucceeded = true;
      })
      .catch((error) => {
        console.error("[agent-resume] notes reload failed:", formatError(error));
      })
      .finally(() => {
        notesReloadInFlight = undefined;
        if (notesReloadQueued) {
          notesReloadQueued = false;
          runNotesReload();
          return;
        }
        if (succeeded || notesReloadAnySucceeded) {
          notesReloadAnySucceeded = false;
          refreshNotesUi(tree);
          scheduleUnifiedSearchIndexSync(() => notifySearchPanelIndexUpdated(), 800);
        }
      });
  };
  const scheduleNotesFsReload = (): void => {
    if (notesFsChangeTimer) {
      clearTimeout(notesFsChangeTimer);
    }
    notesFsChangeTimer = setTimeout(() => {
      notesFsChangeTimer = undefined;
      runNotesReload();
    }, 250);
  };
  let configRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleAgentResumeConfigRefresh = (): void => {
    if (configRefreshTimer) {
      clearTimeout(configRefreshTimer);
    }
    configRefreshTimer = setTimeout(() => {
      configRefreshTimer = undefined;
      void refresh(tree, false);
      void refreshAcpChats(acpTree, false);
    }, 250);
  };
  const initialFavorites = loadFavoriteProjects(context);
  tree.setFavoriteProjects(initialFavorites);
  tree.setSectionOrder(loadSectionOrder(context));
  tree.setProjectSessionSortMode((projectPath) => getProjectSessionSortMode(context, projectPath));
  const buildRunningSessionLookup = (config: vscode.WorkspaceConfiguration) => {
    const pluginSettings = resolvePluginSettings(providerRegistry, (key) => config.get(key));
    const runningSessionHomes: Record<string, string> = {};
    const runningSessionSubdirs: Record<string, string> = {};
    for (const plugin of providerRegistry.all()) {
      const subdir = plugin.manifest.runningSessionSubdir;
      const home = subdir ? pluginSettings.homes[plugin.manifest.id] : undefined;
      if (subdir && home) {
        runningSessionHomes[plugin.manifest.id] = home;
        runningSessionSubdirs[plugin.manifest.id] = subdir;
      }
    }
    return createRunningSessionLookup(runningSessionHomes, undefined, runningSessionSubdirs);
  };
  const initialConfig = vscode.workspace.getConfiguration("agentResume");
  tree.setNestProjectsByDirectory(initialConfig.get<boolean>("nestProjectsByDirectory", true));
  const herdrTracker = new HerdrSessionTracker(
    context,
    initialConfig.get<string>("herdrSocketPath", ""),
    buildRunningSessionLookup(initialConfig),
    initialConfig.get<boolean>("herdrAutoStartDaemon", true)
  );
  setHerdrSessionTracker(herdrTracker);
  setHerdrExtensionContext(context);
  setHerdrTerminalWorkspaceState(context.workspaceState);
  const sessionStatusService = new SessionStatusService({
    herdrTracker,
    acpTracker: acpStatusTracker,
    isHerdrEnabled: () =>
      vscode.workspace.getConfiguration("agentResume").get<boolean>("herdrEnabled", true),
    sessionTitleResolver: (provider, sessionId) =>
      tree.getSessions().find((s) => s.provider === provider && s.id === sessionId)?.title
  });
  activeSessionStatusService = sessionStatusService;
  const revealActiveEntry = async (entry: ActiveSessionEntry): Promise<void> => {
    if (entry.status.sourceMeta.source === "acp") {
      if (!acpChatManager.revealPanel(entry.status.sourceMeta.chatId)) {
        await openAcpChatById(entry.status.sourceMeta.chatId, acpChatManager);
      }
      return;
    }
    if (entry.status.sourceMeta.address) {
      await revealHerdrTerminalByAddress(
        entry.status.sourceMeta.address,
        entry.status.sourceMeta.spaceId,
        entry.title
      );
    }
  };
  const statusBarMonitor = new StatusBarMonitor(sessionStatusService, revealActiveEntry);
  const applyHerdrAvailability = (): void => {
    void vscode.commands.executeCommand(
      "setContext",
      "agentResume.herdrAvailable",
      herdrTracker.isDaemonAvailable()
    );
  };
  const pendingTerminalTransferForWindow = hasPendingTerminalTransferForWindow(context);
  if (initialConfig.get<boolean>("herdrEnabled", true)) {
    void herdrTracker.initialize().then(() => {
      applyHerdrAvailability();
      return restoreBuiltInHerdrTerminals({
        skipPersisted: pendingTerminalTransferForWindow
      });
    });
  }

  const currentProjectFilter = new CurrentProjectFilterController(context);
  const pluginActionCommands = new Map<string, vscode.Disposable>();
  const syncPluginNewSessionCommands = (): void => {
    const wanted = new Map<string, string>();
    for (const plugin of providerRegistry.newSessionPlugins()) {
      const action = plugin.manifest.newSessionActionId;
      if (action) wanted.set(action, plugin.manifest.id);
    }
    for (const [action, disposable] of pluginActionCommands) {
      if (!wanted.has(action)) {
        disposable.dispose();
        pluginActionCommands.delete(action);
      }
    }
    for (const [action, providerId] of wanted) {
      if (pluginActionCommands.has(action)) continue;
      pluginActionCommands.set(
        action,
        vscode.commands.registerCommand(`agentResume.${action}`, (node?: unknown) =>
          openNewSession(tree, node, providerId as AgentProvider, context)
        )
      );
    }
  };
  context.subscriptions.push({
    dispose() {
      for (const disposable of pluginActionCommands.values()) disposable.dispose();
      pluginActionCommands.clear();
    }
  });
  syncPluginNewSessionCommands();
  pluginHost.setReloadHandler(() => {
    syncPluginNewSessionCommands();
    herdrTracker.setRunningSessionLookup(
      buildRunningSessionLookup(vscode.workspace.getConfiguration("agentResume"))
    );
    terminalPanelViewProvider.refreshPreviewAvailability();
    editorWebviewTerminalHost.refreshPreviewAvailability();
    void syncPanelPluginSettings().catch(() => undefined);
    void refreshSettingsPanel();
    tree.refresh();
    gtdTree?.refresh();
    sidebarProvider?.scheduleRefresh(50);
  });
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration("agentResume")) {
      herdrTracker.setRunningSessionLookup(
        buildRunningSessionLookup(vscode.workspace.getConfiguration("agentResume"))
      );
      terminalPanelViewProvider.refreshPreviewAvailability();
      editorWebviewTerminalHost.refreshPreviewAvailability();
      void syncPanelPluginSettings().catch(() => undefined);
    }
  }));
  const sidebarProvider = new SidebarWebviewProvider({
    context,
    tree,
    gtdTree,
    notesTree,
    notesStore,
    currentProjectFilter,
    statusService: sessionStatusService,
    onOpenActiveSwitcher: (filterState) => statusBarMonitor.showQuickPick(filterState),
    onRefreshSessions: () => refresh(tree, true),
    onRefreshNotes: async () => {
      refreshNotesUi(tree, true);
    },
    onOpenSettingsToProjectMenu: () => openSettingsPanelToProjectMenu(context),
    onOpenSettingsToSessionMenu: () => openSettingsPanelToSessionMenu(context),
    onOpenSettingsToMcp: () => openSettingsPanelToMcp(context),
    onNewAcpChat: () => openNewChatSession(acpTree, tree, undefined, acpChatManager, context.extensionUri)
  });
  void reloadPrompt
    .then(async (reloadPrompted) => {
      if (reloadPrompted) {
        return;
      }
      const pending = await loadUpdateNotice(context);
      if (!pending) {
        return;
      }
      sidebarProvider.showWhatsNewNotice(pending.notice, {
        onShown: () => {
          void markWhatsNewShown(context, pending.version);
        }
      });
    })
    .catch((error) => {
      console.error("[agent-resume] update notice check failed:", error);
    });
  const applyCurrentProjectFilterDescriptions = () => {
    const desc = currentProjectFilter.getDescriptionLabel();
    sidebarProvider.setDescription(desc);
  };
  const applyCurrentProjectFilter = () => {
    const scope = currentProjectFilter.getActiveScope();
    tree.setProjectFilter(scope);
    acpTree.setProjectFilter(scope);
    gtdTree?.setProjectFilter(scope);
    notesTree?.setProjectFilter(scope);
    applyCurrentProjectFilterDescriptions();
    sidebarProvider.scheduleRefresh();
  };
  void currentProjectFilter.initialize();
  tree.setWorkspaceRoots(currentProjectFilter.getWorkspaceRoots());
  applyCurrentProjectFilter();

  const refreshAfterPreviewChange = async () => {
    await Promise.all([
      refresh(tree, false),
      refreshAcpChats(acpTree, false)
    ]);
    await Promise.all([
      refreshSessionSearchPanel(),
      refreshSessionManagerPanel()
    ]);
  };

  const openTerminalSessionPreview = async (ref: TerminalSessionRef): Promise<void> => {
    const session = await resolveSessionById(tree, ref.provider, ref.id);
    if (!session) {
      void vscode.window.showInformationMessage(t("notification.terminalNoPreviewSession"));
      return;
    }
    await openSessionPreviewPanel(session, tree, refreshAfterPreviewChange, context, acpChatManager);
  };
  const resolveHerdrPreviewFallback = async (
    term: Parameters<typeof extractHerdrTitleLookupKey>[0],
    claimedSessionKeys: ReadonlySet<string>
  ): Promise<TerminalSessionRef | undefined> => {
    const lookup = extractHerdrTitleLookupKey(term);
    if (!lookup) {
      return undefined;
    }
    const candidates = await querySessionsByExactTitle(
      loadCatalogSettings().dbPath,
      lookup.provider,
      lookup.title
    );
    return resolveHerdrTerminalSessionRef(term, undefined, candidates, claimedSessionKeys);
  };
  terminalPanelViewProvider.setSessionPreviewHandler(
    openTerminalSessionPreview,
    resolveHerdrPreviewFallback
  );
  editorWebviewTerminalHost.setSessionPreviewHandler(
    openTerminalSessionPreview,
    resolveHerdrPreviewFallback
  );

  const refreshAfterSearchChange = async () => {
    await Promise.all([
      refresh(tree, false),
      refreshAcpChats(acpTree, false)
    ]);
    await Promise.all([
      refreshSessionManagerPanel(),
      refreshSessionPreviewPanel()
    ]);
  };

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SidebarWebviewProvider.viewId, sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    sidebarProvider,
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      tree.setWorkspaceRoots(currentProjectFilter.getWorkspaceRoots());
    }),
    tree.onDidChangeTreeData(() => {
      sessionStatusService.invalidateCaches();
      terminalPanelViewProvider.refreshPreviewAvailability();
      editorWebviewTerminalHost.refreshPreviewAvailability();
      sidebarProvider.markTabsDirty(["sessions"]);
      sidebarProvider.scheduleRefresh();
    }),
    acpTree.onDidChangeTreeData(() => sidebarProvider.scheduleRefresh()),
    gtdTree.onDidChangeTreeData(() => {
      sidebarProvider.markTabsDirty(["gtd"]);
      sidebarProvider.scheduleRefresh();
    }),
    notesTree.onDidChangeTreeData(() => {
      sidebarProvider.markTabsDirty(["notes"]);
      sidebarProvider.scheduleRefresh();
    }),
    currentProjectFilter,
    currentProjectFilter.onDidChange(() => applyCurrentProjectFilter()),
    herdrTracker,
    herdrTracker.onDidChange(() => {
      backgroundAutoRename?.onHerdrTerminalsChanged(herdrTracker.getTerminals());
      applyHerdrAvailability();
    }),
    sessionStatusService,
    sessionStatusService.onDidChange(() => {
      sidebarProvider.scheduleStatusPatch();
    }),
    statusBarMonitor,
    backgroundAutoRename,
    {
      dispose: () => {
        activeSessionStatusService = undefined;
        setActiveAcpStatusTracker(undefined);
        acpStatusTracker.dispose();
      }
    },
    { dispose: () => setHerdrSessionTracker(undefined) },
    {
      dispose: () => {
        terminalPanelViewProvider.setSessionPreviewHandler(undefined);
        editorWebviewTerminalHost.setSessionPreviewHandler(undefined);
      }
    },
    { dispose: () => disposeBuiltInHerdrTerminals() },
    { dispose: () => acpChatManager.dispose() },
    vscode.window.registerWebviewPanelSerializer("agentResume.settings", {
      async deserializeWebviewPanel(panel) {
        await restoreSettingsPanel(panel, context);
      }
    }),
    vscode.window.registerWebviewPanelSerializer("agentResume.sessionManager", {
      async deserializeWebviewPanel(panel) {
        await restoreSessionManagerPanel(
          panel,
          context,
          tree,
          () => buildHistoryLoadOptions(vscode.workspace.getConfiguration("agentResume")),
          () => refresh(tree, false),
          acpChatManager
        );
      }
    }),
    vscode.window.registerWebviewPanelSerializer("agentResume.searchSessions", {
      async deserializeWebviewPanel(panel) {
        await restoreSearchSessionsPanel(panel, context, tree, refreshAfterSearchChange, acpChatManager);
      }
    }),
    vscode.window.registerWebviewPanelSerializer("agentResume.reportViewer", {
      async deserializeWebviewPanel(panel) {
        await restoreReportPanel(panel, context, tree, refreshAfterPreviewChange, acpChatManager);
      }
    }),
    vscode.window.registerWebviewPanelSerializer("agentResume.sessionPreview", {
      async deserializeWebviewPanel(panel, state) {
        await restoreSessionPreviewPanel(panel, state, tree, refreshAfterPreviewChange, context, acpChatManager);
      }
    }),
    vscode.window.registerWebviewPanelSerializer("agentResume.acpChatPanel", {
      async deserializeWebviewPanel(panel, state) {
        const chatId =
          typeof (state as { chatId?: unknown } | undefined)?.chatId === "string"
            ? (state as { chatId: string }).chatId
            : undefined;
        if (!chatId) {
          panel.dispose();
          return;
        }
        const record = await getAcpRecord(panelHomeFromConfig(), chatId);
        if (!record) {
          panel.dispose();
          return;
        }
        acpChatManager.restore(panel, record);
      }
    }),
    vscode.window.registerWebviewPanelSerializer(HERDR_WEBVIEW_VIEW_TYPE, {
      async deserializeWebviewPanel(panel, state) {
        await restoreHerdrWebviewTerminalPanel(panel, state, {
          skipPersisted: pendingTerminalTransferForWindow
        });
      }
    }),
    vscode.window.registerWebviewViewProvider(TERMINAL_PANEL_VIEW_ID, terminalPanelViewProvider, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    {
      dispose: () => {
        if (acpStoreRefreshTimer) {
          clearTimeout(acpStoreRefreshTimer);
        }
        acpStoreWatcher?.dispose();
        if (catalogDbRefreshTimer) {
          clearTimeout(catalogDbRefreshTimer);
        }
        catalogDbWatcher?.dispose();
        if (notesFsChangeTimer) {
          clearTimeout(notesFsChangeTimer);
        }
        if (configRefreshTimer) {
          clearTimeout(configRefreshTimer);
        }
      }
    },
    vscode.commands.registerCommand("agentResume.closeActiveTerminalSession", () => {
      const closed =
        editorWebviewTerminalHost.closeFocusedSession() ||
        terminalPanelViewProvider.closeFocusedSession();
      if (!closed || terminalCloseShortcutNoticeShown) {
        return;
      }
      terminalCloseShortcutNoticeShown = true;
      void context.globalState.update(terminalCloseShortcutNoticeKey, true);
      void vscode.window.showInformationMessage(
        t("notification.terminalCloseSessionShortcut", "Cmd+W")
      );
    }),
    vscode.commands.registerCommand("agentResume.newActiveTerminalSession", async (arg?: unknown) => {
      const fromPanel = arg === "panel";
      if (!fromPanel && !editorWebviewTerminalHost.isFocused() && !terminalPanelViewProvider.isFocused()) {
        return;
      }
      if (agentTerminalNewSessionAction() === "defaultAgent") {
        await newSessionFromEditor(context, tree, acpTree, acpChatManager);
        return;
      }
      if (fromPanel) {
        return;
      }
      editorWebviewTerminalHost.newFocusedSession() || terminalPanelViewProvider.newFocusedSession();
    }),
    vscode.commands.registerCommand("agentResume.refresh", () => refresh(tree, true)),
    vscode.commands.registerCommand("agentResume.refreshGtd", () => refresh(tree, true)),
    vscode.commands.registerCommand("agentResume.refreshAcpChats", () => refreshAcpChats(acpTree, true)),
    vscode.commands.registerCommand("agentResume.enableCurrentProjectFilter", async () => {
      await currentProjectFilter.setEnabled(true);
      if (currentProjectFilter.getWorkspaceRoots().length === 0) {
        void vscode.window.showInformationMessage(t("notification.currentProjectFilterNoWorkspace"));
      }
    }),
    vscode.commands.registerCommand("agentResume.disableCurrentProjectFilter", async () => {
      await currentProjectFilter.setEnabled(false);
    }),
    vscode.commands.registerCommand("agentResume.toggleCurrentProjectFilter", async () => {
      const next = await currentProjectFilter.toggle();
      if (next && currentProjectFilter.getWorkspaceRoots().length === 0) {
        void vscode.window.showInformationMessage(t("notification.currentProjectFilterNoWorkspace"));
      }
    }),
    vscode.commands.registerCommand("agentResume.search", () =>
      searchAndOpen(context, tree, refreshAfterSearchChange, acpChatManager)
    ),
    vscode.commands.registerCommand("agentResume.openReport", () =>
      openReportPanel(context, tree, refreshAfterPreviewChange, acpChatManager)
    ),
    vscode.commands.registerCommand("agentResume.showActiveSessions", () =>
      statusBarMonitor.showQuickPick()
    ),
    vscode.commands.registerCommand("agentResume.openSessionManager", () =>
      openSessionManagerPanel(
        context,
        tree,
        () => buildHistoryLoadOptions(vscode.workspace.getConfiguration("agentResume")),
        () => refresh(tree, false),
        acpChatManager
      )
    ),
    vscode.commands.registerCommand("agentResume.setSessionGtdStatus", (nodeOrSession?: unknown) =>
      setSessionGtdStatusCommand(tree, nodeOrSession)
    ),
    vscode.commands.registerCommand("agentResume.clearDoneGtdStatus", () => clearDoneGtdStatusCommand(tree)),
    vscode.commands.registerCommand("agentResume.renameSession", (nodeOrSession?: unknown) =>
      renameSessionCommand(tree, nodeOrSession, context, acpTree)
    ),
    vscode.commands.registerCommand("agentResume.archiveSession", (nodeOrSession?: unknown) =>
      void archiveSessionCommand(tree, nodeOrSession)
    ),
    vscode.commands.registerCommand("agentResume.unarchiveSession", (nodeOrSession?: unknown) =>
      void unarchiveSessionCommand(tree, nodeOrSession)
    ),
    vscode.commands.registerCommand("agentResume.previewSession", (nodeOrSession?: unknown) => {
      const session = resolveSession(tree, nodeOrSession);
      if (session) {
        void openSessionPreviewPanel(session, tree, refreshAfterPreviewChange, context, acpChatManager);
      }
    }),
    vscode.commands.registerCommand("agentResume.showMoreRecent", () => tree.showMoreRecent()),
    vscode.commands.registerCommand("agentResume.showMoreProjects", () => tree.showMoreProjects()),
    vscode.commands.registerCommand("agentResume.showMoreProjectSessions", (projectKey?: string) =>
      tree.showMoreProjectSessions(projectKey)
    ),
    vscode.commands.registerCommand("agentResume.showMoreArchived", () => tree.showMoreArchived()),
    vscode.commands.registerCommand("agentResume.showMoreGtdStatus", (status?: GtdStatus) =>
      gtdTree?.showMoreStatus(status)
    ),
    vscode.commands.registerCommand("agentResume.quickSwitchSession", () =>
      quickSwitchSession(context, tree, {
        dbPath: loadCatalogSettings().dbPath,
        openSession: (session) => openResolvedSession(session, context, acpChatManager),
        openPreview: (session) => {
          void openSessionPreviewPanel(session, tree, refreshAfterPreviewChange, context, acpChatManager);
        }
      })
    ),
    vscode.commands.registerCommand("agentResume.resumeRecentSession", () =>
      resumeRecentSession(context, tree, {
        dbPath: loadCatalogSettings().dbPath,
        openSession: (session) => openResolvedSession(session, context, acpChatManager)
      })
    ),
    vscode.commands.registerCommand("agentResume.quickSwitchPreviewSession", () => handleQuickSwitchPreview()),
    vscode.commands.registerCommand("agentResume.quickSwitchResumeWithTarget", () => handleQuickSwitchPickTarget()),
    vscode.commands.registerCommand("agentResume.quickSwitchToggleScope", () => handleQuickSwitchToggleScope()),
    vscode.commands.registerCommand("agentResume.newSession", (node?: unknown, acpProvider?: unknown) =>
      newSession(context, tree, acpTree, acpChatManager, node, acpProvider)
    ),
    vscode.commands.registerCommand("agentResume.openLongChat", () =>
      openLongChatSession(tree, acpTree, acpChatManager)
    ),
    vscode.commands.registerCommand("agentResume.openSession", (nodeOrSession?: unknown) => {
      const argument =
        nodeOrSession && typeof nodeOrSession === "object"
          ? (nodeOrSession as { kind?: unknown; createdAt?: unknown })
          : undefined;
      if (argument && (argument.kind === "chat" || typeof argument.createdAt === "number")) {
        const record = acpTree.getRecordFromNode(nodeOrSession);
        if (record) {
          void openAcpChatById(record.id, acpChatManager);
          return;
        }
      }
      const session = resolveSession(tree, nodeOrSession);
      if (session) {
        void openResolvedSession(session, context, acpChatManager);
      }
    }),
    vscode.commands.registerCommand("agentResume.renameAcpChat", (nodeOrRecord?: unknown) =>
      renameAcpChatCommand(acpTree, nodeOrRecord, refreshAfterAcpChange)
    ),
    vscode.commands.registerCommand("agentResume.copyResumeCommand", async (nodeOrSession?: unknown) => {
      const session = resolveSession(tree, nodeOrSession);
      if (!session) {
        return;
      }
      await repairOmpSessionBeforeResume(session);
      await vscode.env.clipboard.writeText(buildResumeCommand(session));
      vscode.window.showInformationMessage(t("notification.resumeCommandCopied"));
    }),
    vscode.commands.registerCommand("agentResume.openFolder", (node?: unknown) => openFolder(tree, node)),
    vscode.commands.registerCommand("agentResume.openProjectTerminal", (node?: unknown) =>
      openProjectInTerminal(tree, node)
    ),
    vscode.commands.registerCommand("agentResume.openProject", (nodeOrSession?: unknown) =>
      openFolderAndResume(context, tree, nodeOrSession)
    ),
    vscode.commands.registerCommand("agentResume.openInGhostty", (nodeOrSession?: unknown) =>
      openSessionInGhostty(tree, nodeOrSession)
    ),
    vscode.commands.registerCommand("agentResume.openInHerdr", (nodeOrSession?: unknown) =>
      openSessionInHerdr(tree, nodeOrSession, context)
    ),
    vscode.commands.registerCommand("agentResume.linkHerdrTerminal", (nodeOrSession?: unknown) =>
      runHerdrSessionAction(tree, nodeOrSession, linkHerdrTerminal)
    ),
    vscode.commands.registerCommand("agentResume.unlinkHerdrTerminal", (nodeOrSession?: unknown) =>
      runHerdrSessionAction(tree, nodeOrSession, unlinkHerdrTerminal)
    ),
    vscode.commands.registerCommand("agentResume.revealInHerdrTerminal", (nodeOrSession?: unknown) =>
      runHerdrSessionAction(tree, nodeOrSession, revealHerdrTerminal)
    ),
    vscode.commands.registerCommand("agentResume.startHerdrDaemon", async () => {
      if (!herdrTracker.isHerdrCliInstalled()) {
        await promptInstallHerdrCore(herdrTracker);
        return;
      }
      const alreadyRunning = herdrTracker.isDaemonAvailable();
      const ready = await herdrTracker.ensureDaemonReady({ forceStart: true });
      applyHerdrAvailability();
      if (ready.available) {
        void vscode.window.showInformationMessage(
          alreadyRunning && !ready.started
            ? t("notification.herdrDaemonAlreadyRunning")
            : t("notification.herdrDaemonStarted")
        );
        void maybeRecommendHerdrBridge(context, herdrTracker);
        return;
      }
      void vscode.window.showWarningMessage(
        ready.error
          ? t("warning.herdrDaemonStartFailed", ready.error)
          : t("warning.herdrDaemonOffline")
      );
    }),
    vscode.commands.registerCommand("agentResume.installHerdrCore", () => {
      installHerdrCoreInTerminal(herdrTracker);
    }),
    vscode.commands.registerCommand("agentResume.openInCodexApp", (nodeOrSession?: unknown) =>
      openSessionInCodexApp(tree, nodeOrSession)
    ),
    vscode.commands.registerCommand("agentResume.openInClaudeCodePanel", (nodeOrSession?: unknown) =>
      openSessionInClaudeCodePanel(context, tree, nodeOrSession)
    ),
    vscode.commands.registerCommand("agentResume.openInCodexIdePanel", (nodeOrSession?: unknown) =>
      openSessionInCodexIdePanel(context, tree, nodeOrSession)
    ),
    vscode.commands.registerCommand("agentResume.newCodexAppSession", (node?: unknown) => openNewCodexAppSession(tree, node)),
    vscode.commands.registerCommand("agentResume.favoriteProject", (node?: unknown) =>
      favoriteProject(context, tree, node)
    ),
    vscode.commands.registerCommand("agentResume.unfavoriteProject", (node?: unknown) =>
      unfavoriteProject(context, tree, node)
    ),
    vscode.commands.registerCommand("agentResume.archiveProject", (node?: unknown) => void archiveProjectCommand(tree, node)),
    vscode.commands.registerCommand("agentResume.unarchiveProject", (node?: unknown) => void unarchiveProjectCommand(tree, node)),
    vscode.commands.registerCommand("agentResume.setProjectAlias", (node?: unknown) =>
      setProjectAliasCommand(tree, acpTree, node)
    ),
    vscode.commands.registerCommand("agentResume.sortProjectSessionsUpdatedDesc", (node?: unknown) =>
      setProjectSortMode(context, tree, node, "updatedDesc")
    ),
    vscode.commands.registerCommand("agentResume.sortProjectSessionsUpdatedAsc", (node?: unknown) =>
      setProjectSortMode(context, tree, node, "updatedAsc")
    ),
    vscode.commands.registerCommand("agentResume.sortProjectSessionsTitleAsc", (node?: unknown) =>
      setProjectSortMode(context, tree, node, "titleAsc")
    ),
    vscode.commands.registerCommand("agentResume.sortProjectSessionsTitleDesc", (node?: unknown) =>
      setProjectSortMode(context, tree, node, "titleDesc")
    ),
    vscode.commands.registerCommand("agentResume.openSettings", () => openSettingsPanel(context)),
    vscode.commands.registerCommand("agentResume.support", () => openSupportPanel(context)),
    vscode.commands.registerCommand("agentResume.checkPlugins", () =>
      checkPluginsCommand(() => openSettingsPanelToPlugins(context))
    ),
    vscode.commands.registerCommand("agentResume.showWhatsNew", async () => {
      const notice = await loadCurrentWhatsNewNotice(context);
      if (!notice) {
        void vscode.window.showInformationMessage(t("whatsNew.unavailable"));
        return;
      }
      sidebarProvider.showWhatsNewNotice(notice, { reveal: true });
    }),
    vscode.commands.registerCommand("agentResume.openAcpSettings", () => openSettingsPanelToAcp(context)),
    vscode.commands.registerCommand("agentResume.configureMcp", async () => {
      await configureMcpCommand(context);
      sidebarProvider.scheduleRefresh(50);
    }),
    vscode.commands.registerCommand("agentResume.configureRecallHook", async () => {
      await configureRecallHookCommand(context);
    }),
    vscode.commands.registerCommand("agentResume.openDocumentation", () =>
      vscode.env.openExternal(vscode.Uri.parse(PANEL_DOC_README))
    ),
    vscode.commands.registerCommand("agentResume.reportIssue", () =>
      vscode.env.openExternal(vscode.Uri.parse(PANEL_DOC_ISSUES))
    ),
    vscode.commands.registerCommand("agentResume.autoRenameSession", (nodeOrSession?: unknown) =>
      autoRenameSessionCommand(tree, nodeOrSession, context, () => refresh(tree, false), acpTree, acpChatManager)
    ),
    vscode.commands.registerCommand("agentResume.openSessionNote", (nodeOrSession?: unknown) => {
      if (!notesStore) {
        return;
      }
      void openSessionNoteCommand(notesStore, tree, acpTree, gtdTree, nodeOrSession, () =>
        refreshNotesUi(tree)
      );
    }),
    vscode.commands.registerCommand("agentResume.deleteSessionNote", (nodeOrSession?: unknown) => {
      if (!notesStore) {
        return;
      }
      void deleteSessionNoteCommand(notesStore, tree, acpTree, gtdTree, nodeOrSession, () =>
        refreshNotesUi(tree)
      );
    }),
    vscode.commands.registerCommand("agentResume.openProjectNote", (node?: unknown) => {
      if (!notesStore) {
        return;
      }
      void openProjectNoteCommand(notesStore, tree, acpTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.deleteProjectNote", (node?: unknown) => {
      if (!notesStore) {
        return;
      }
      void deleteProjectNoteCommand(notesStore, tree, acpTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.newSessionNote", (nodeOrSession?: unknown) => {
      if (!notesStore) {
        return;
      }
      void newSessionNoteCommand(notesStore, tree, acpTree, gtdTree, nodeOrSession, () =>
        refreshNotesUi(tree)
      );
    }),
    vscode.commands.registerCommand("agentResume.newProjectNote", (node?: unknown) => {
      if (!notesStore) {
        return;
      }
      void newProjectNoteCommand(notesStore, tree, acpTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.openNote", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void openNoteCommand(notesStore, notesTree, node);
    }),
    vscode.commands.registerCommand("agentResume.setNoteGtdStatus", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void setNoteGtdStatusCommand(notesStore, notesTree, node, () => refreshNotesUi(tree, true));
    }),
    vscode.commands.registerCommand("agentResume.deleteNote", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void deleteNoteCommand(notesStore, notesTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.renameNote", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void renameNoteCommand(notesStore, notesTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.newNote", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void newNoteFromNotesViewCommand(notesStore, tree, notesTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.moveNote", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void moveNoteCommand(notesStore, tree, notesTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.archiveNote", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void archiveNoteCommand(notesStore, notesTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.unarchiveNote", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void unarchiveNoteCommand(notesStore, notesTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.archiveNoteFolder", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void archiveNoteFolderCommand(notesStore, notesTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.unarchiveNoteFolder", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void unarchiveNoteFolderCommand(notesStore, notesTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.newNoteFolder", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void newNoteFolderCommand(notesStore, tree, notesTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.renameNoteFolder", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void renameNoteFolderCommand(notesStore, notesTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.deleteNoteFolder", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void deleteNoteFolderCommand(notesStore, notesTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.importNotes", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void importNotesCommand(notesStore, tree, notesTree, node, () => refreshNotesUi(tree));
    }),
    vscode.commands.registerCommand("agentResume.filterNotes", () => {
      if (!notesTree) {
        return;
      }
      void filterNotesCommand(notesTree);
    }),
    vscode.commands.registerCommand("agentResume.clearNotesFilter", () => {
      if (!notesTree) {
        return;
      }
      void clearNotesFilterCommand(notesTree);
    }),
    vscode.commands.registerCommand("agentResume.refreshNotes", () => {
      void refreshNotesUi(tree, true);
    }),
    vscode.commands.registerCommand("agentResume.revealNoteInOS", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void revealNoteInOsCommand(notesStore, notesTree, node);
    }),
    vscode.commands.registerCommand("agentResume.openNotesFolder", () => {
      if (!notesStore) {
        return;
      }
      void openNotesFolderCommand(notesStore);
    }),
    vscode.commands.registerCommand("agentResume.copyNotePath", (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      void copyNotePathCommand(notesStore, notesTree, node);
    }),
    vscode.commands.registerCommand("agentResume.insertNoteImage", () => {
      if (!notesStore) {
        return;
      }
      void insertNoteImageCommand(notesStore);
    }),
    vscode.commands.registerCommand("agentResume.sendNoteToHerdr", async (node?: unknown) => {
      if (!notesStore || !notesTree) {
        return;
      }
      const record = notesTree.getNoteFromNode(node);
      if (!record) {
        return;
      }
      await deliverNoteToSession(record, notesStore.absolutePath(record), context);
    }),
    vscode.commands.registerCommand("agentResume.sendSelectionToSession", (arg?: unknown) =>
      sendEditorSelectionToSession(context, arg)
    ),
    vscode.commands.registerCommand(
      "agentResume.sendTerminalSelectionToSession",
      (terminalArg?: unknown) =>
        sendTerminalSelectionToSession(context, asTerminal(terminalArg))
    ),
    vscode.commands.registerCommand("agentResume.newAgentHere", (arg?: unknown) =>
      newAgentHere(context, tree, acpTree, acpChatManager, arg)
    ),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (document.uri.scheme !== "file" || !notesStore) {
        return;
      }
      const root = notesRoot(notesStore.getPanelHome());
      if (document.uri.fsPath.startsWith(root)) {
        // The notes file watcher already covers saves; route through the same debounced
        // scheduler so a single save triggers exactly one reload.
        scheduleNotesFsReload();
      }
    }),
    ...getCliHandoffTargets().map((target) =>
      vscode.commands.registerCommand(handoffCommandId(target), (nodeOrSource?: unknown) => {
        void executeHandoffCommand(nodeOrSource, { target }, {
          context,
          acpChatManager,
          sessionTree: tree,
          acpTree
        }).then(() => refreshAfterAcpChange());
      })
    ),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("agentResume.nestProjectsByDirectory")) {
        tree.setNestProjectsByDirectory(
          vscode.workspace.getConfiguration("agentResume").get<boolean>("nestProjectsByDirectory", true)
        );
      }
      if (
        event.affectsConfiguration("agentResume.projectMenu.actions") ||
        event.affectsConfiguration("agentResume.projectMenu.mainActions") ||
        event.affectsConfiguration("agentResume.projectMenu.itemOrder")
      ) {
        sidebarProvider.scheduleRefresh();
      }
      if (
        event.affectsConfiguration("agentResume.sessionMenu.actions") ||
        event.affectsConfiguration("agentResume.sessionMenu.mainActions") ||
        event.affectsConfiguration("agentResume.sessionMenu.itemOrder")
      ) {
        sidebarProvider.scheduleRefresh();
      }
      if (event.affectsConfiguration("agentResume.codexIdePanelResume")) {
        void applyCodexIdePanelContext();
        sidebarProvider.scheduleRefresh();
      }
      if (
        event.affectsConfiguration("agentResume.herdrSocketPath") ||
        event.affectsConfiguration("agentResume.herdrEnabled") ||
        event.affectsConfiguration("agentResume.herdrAutoStartDaemon")
      ) {
        const cfg = vscode.workspace.getConfiguration("agentResume");
        const enabled = cfg.get<boolean>("herdrEnabled", true);
        herdrTracker.setAutoStartDaemon(cfg.get<boolean>("herdrAutoStartDaemon", true));
        herdrTracker.setEnabled(enabled);
        if (enabled) {
          herdrTracker.setSocketPath(cfg.get<string>("herdrSocketPath", ""));
        }
      }
      if (
        event.affectsConfiguration("agentResume.panelHome") ||
        event.affectsConfiguration("agentResume.catalog.dbPath")
      ) {
        replaceAcpStoreWatcher();
        replaceCatalogDbWatcher();
      }
      if (event.affectsConfiguration("agentResume.uiLanguage")) {
        void refreshAllLocalizedUi(false).then(() => {
          applyCurrentProjectFilterDescriptions();
        });
        if (isOutputLanguageFollowingUi()) {
          void refresh(tree, false);
        }
      }
      if (event.affectsConfiguration("agentResume") && !event.affectsConfiguration("agentResume.uiLanguage")) {
        // Burst coalescing: multi-key saves fire this once per key; one debounced refresh
        // (single-flight inside refresh()) replaces the storm.
        scheduleAgentResumeConfigRefresh();
      }
    })
  );

  void applyCodexIdePanelContext();
  void Promise.all([
    migrateSummariesFromGlobalState(context),
    projectAliasStore.initialize(context),
    sessionGtdStore.initialize(),
    notesStore.initialize()
  ])
    .then(() => {
      if (gtdTree) {
        applyProjectAndGtdResolvers(tree, acpTree, gtdTree);
      }
      notesTree?.setProjectDisplayName((projectPath) => tree.getProjectDisplayName(projectPath));
      void refresh(tree, false);
      void refreshAcpChats(acpTree, false);
    })
    .catch((error) => {
      console.error("[agent-resume] Failed to initialize catalog stores during activate:", error);
      void refresh(tree, false);
      void refreshAcpChats(acpTree, false);
    });
  void consumePendingTerminalTransfer(context)
    .catch((error) => {
      console.error("[agent-resume] Failed to consume pending terminal transfer:", error);
    })
    .then(() => consumePendingResumeForWorkspace(context));

  const notesWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(notesRoot(panelHomeFromConfig())), "**/*.md")
  );
  const onNotesFsChange = () => {
    scheduleNotesFsReload();
  };
  context.subscriptions.push(
    notesWatcher,
    notesWatcher.onDidCreate(onNotesFsChange),
    notesWatcher.onDidChange(onNotesFsChange),
    notesWatcher.onDidDelete(onNotesFsChange)
  );

  registerLocalizedUiRefreshTargets({
    sessionTree: { refresh: () => tree.refresh() },
    acpTree: { refresh: () => acpTree.refresh() },
    gtdTree: { refresh: () => gtdTree?.refresh() },
    notesTree: { refresh: () => notesTree?.refresh() },
    refreshSettingsPanel,
    refreshSessionSearch: refreshSessionSearchPanel,
    refreshSessionPreview: refreshSessionPreviewPanel,
    refreshSessionManager: refreshSessionManagerPanel,
    refreshReportPanel,
    refreshAcpChatPanels,
    refreshSidebarPanel: () => sidebarProvider.refreshLocalizedUi()
  });

  onDidChangeSessionsEmitter = new vscode.EventEmitter<void>();
  context.subscriptions.push(
    onDidChangeSessionsEmitter,
    tree.onDidChangeTreeData(() => {
      onDidChangeSessionsEmitter?.fire();
    })
  );

  const collectApiSessions = (): AgentSession[] => {
    const merged = new Map<string, AgentSession>();
    for (const s of recentApiSessions) {
      merged.set(`${s.provider}:${s.id}`, s);
    }
    for (const s of tree.getSessions()) {
      merged.set(`${s.provider}:${s.id}`, s);
    }
    return [...merged.values()];
  };
  const toApiSessionSummary = (session: AgentSession): AgentResumeSessionSummary => ({
    provider: session.provider,
    id: session.id,
    title: session.title,
    projectPath: session.projectPath,
    summary: session.sessionSummary,
    updatedAt: session.updatedAt
  });

  return {
    version: 1,
    onDidChangeSessions: onDidChangeSessionsEmitter.event,
    windowHost: {
      version: 1,
      onDidChangeWindows: onDidChangeHerdrWindowsEmitter.event,
      onDidInputTerminal: onDidInputHerdrTerminalEmitter.event,
      canHostHerdrTerminal: canHostBuiltInHerdrTerminal,
      openHerdrTerminalBuiltIn: openBuiltInHerdrTerminal,
      focusHerdrTerminal: focusBuiltInHerdrTerminal,
      hasHerdrTerminal: hasBuiltInHerdrTerminal,
      getActiveHerdrTerminal: getActiveBuiltInHerdrTerminal,
      getOpenHerdrTerminals: getOpenBuiltInHerdrTerminals,
      prefillHerdrTerminal: prefillBuiltInHerdrTerminal,
      restoreHerdrTerminals: restoreBuiltInHerdrTerminalsForHost,
      closeHerdrTerminal: closeBuiltInHerdrTerminal
    },
    focusOpenHerdrTerminal(address: string): boolean {
      return focusBuiltInHerdrTerminal(address);
    },
    listSessions(): AgentResumeSessionSummary[] {
      return [...collectApiSessions()].sort((a, b) => b.updatedAt - a.updatedAt).map(toApiSessionSummary);
    },
    findSessionForTerminal(query: AgentResumeTerminalQuery): AgentResumeSessionSummary | undefined {
      const sessions = collectApiSessions();
      if (sessions.length === 0) {
        return undefined;
      }

      if (query.sessionId) {
        const exact = sessions.find(
          (s) => s.id === query.sessionId && (!query.provider || s.provider === query.provider)
        );
        if (exact) {
          return {
            provider: exact.provider,
            id: exact.id,
            title: exact.title,
            projectPath: exact.projectPath,
            summary: exact.sessionSummary,
            updatedAt: exact.updatedAt
          };
        }
      }

      const normCwd = normalizePathForMatch(query.cwd);
      if (!normCwd || !query.provider) {
        return undefined;
      }

      const candidates = sessions.filter((s) => {
        if (s.provider !== query.provider) {
          return false;
        }
        const paths = [s.projectPath, s.nativeProjectPath]
          .map((p) => normalizePathForMatch(p))
          .filter(Boolean);
        return paths.some(
          (p) => p === normCwd || normCwd.startsWith(`${p}${path.sep}`) || p.startsWith(`${normCwd}${path.sep}`)
        );
      });

      if (candidates.length === 0) {
        return undefined;
      }

      const exactDirCandidates = candidates.filter((s) =>
        [s.projectPath, s.nativeProjectPath]
          .map((p) => normalizePathForMatch(p))
          .includes(normCwd)
      );
      const pool = exactDirCandidates.length > 0 ? exactDirCandidates : candidates;

      let best = pool[0];
      if (query.updatedNearMs && query.updatedNearMs > 0) {
        let bestDelta = Math.abs(best.updatedAt - query.updatedNearMs);
        for (const s of pool.slice(1)) {
          const delta = Math.abs(s.updatedAt - query.updatedNearMs);
          if (delta < bestDelta) {
            best = s;
            bestDelta = delta;
          }
        }
        // Avoid linking unrelated stale sessions (> 6h away) when only directory matched
        if (bestDelta > 6 * 60 * 60 * 1000) {
          return undefined;
        }
      }

      return {
        provider: best.provider,
        id: best.id,
        title: best.title,
        projectPath: best.projectPath,
        summary: best.sessionSummary,
        updatedAt: best.updatedAt
      };
    },
    linkSessionToTerminal(session: { provider: AgentProvider; id: string }, address: string) {
      if (!herdrTracker || !herdrTracker.isDaemonAvailable()) {
        return Promise.resolve<HerdrLinkOutcome>({
          ok: false,
          reason: "write-failed",
          detail: "Herdr daemon is unavailable"
        });
      }
      return linkSessionToTerminalByAddress(herdrTracker, session, address);
    },
    unlinkSessionFromTerminal(session: { provider: AgentProvider; id: string }, address: string) {
      if (!herdrTracker || !herdrTracker.isDaemonAvailable()) {
        return Promise.resolve<HerdrUnlinkOutcome>({
          ok: false,
          reason: "write-failed",
          detail: "Herdr daemon is unavailable"
        });
      }
      return unlinkSessionFromTerminalByAddress(herdrTracker, session, address);
    }
  };
}

export function deactivate(): void {
  backgroundAutoRename = undefined;
  disposeSharedPipelineWatcher();
  void closeAllDispatchBridges();
  // AcpChatManager disposes via context.subscriptions.
}

let refreshInFlight: Promise<void> | undefined;
let refreshPending = false;
let refreshPendingToast = false;

async function refresh(tree: SessionTreeProvider, showToast: boolean): Promise<void> {
  // Single-flight with tail queueing: concurrent callers (settings save, watcher, ACP
  // change, …) coalesce into one follow-up pass after the in-flight sync finishes so
  // mid-sync setting/file changes are never dropped.
  if (refreshInFlight) {
    refreshPending = true;
    refreshPendingToast = refreshPendingToast || showToast;
    return refreshInFlight;
  }
  let run: Promise<void> | undefined;
  run = Promise.resolve().then(async (): Promise<void> => {
  try {
  let currentShowToast = showToast;
  do {
  refreshPending = false;
  refreshPendingToast = false;
  const config = vscode.workspace.getConfiguration("agentResume");
  const loadOptions = buildHistoryLoadOptions(config);
  const catalog = loadCatalogSettings(config);

  try {
    catalogSelfSyncInFlight += 1;
    let result: Awaited<ReturnType<typeof syncCatalog>>;
    try {
      result = await syncCatalog(loadOptions, catalog);
    } finally {
      lastCatalogSelfSyncAt = Date.now();
      catalogSelfSyncInFlight = Math.max(0, catalogSelfSyncInFlight - 1);
    }
    const llmConfig = extensionContext ? await getLlmConfig(extensionContext) : undefined;
    await Promise.all([
      projectAliasStore?.reload(),
      sessionGtdStore?.reload(),
      notesStore?.reload(),
      readCatalogArchiveSignature(catalog.dbPath).then((signature) => {
        lastCatalogArchiveSignature = signature;
      })
    ]);
    tree.setCatalogSource({
      dbPath: catalog.dbPath,
      outputLanguage: llmConfig?.outputLanguage,
      warnings: result.warnings
    });
    gtdTree?.setCatalogSource({
      dbPath: catalog.dbPath,
      outputLanguage: llmConfig?.outputLanguage,
      warnings: result.warnings
    });
    const noteSessionKeys = (notesStore?.getAllNotes() ?? [])
      .filter((note) => note.scope === "session" && note.provider && note.agentSessionId)
      .map((note) => ({ provider: note.provider!, id: note.agentSessionId! }));
    const [noteSessions, recentPage] = await Promise.all([
      querySessionsByKeys(catalog.dbPath, noteSessionKeys, llmConfig?.outputLanguage),
      queryRecentSessionsPage(catalog.dbPath, {
        limit: 150,
        offset: 0,
        outputLanguage: llmConfig?.outputLanguage
      }).catch(() => ({ sessions: [] as AgentSession[] }))
    ]);
    recentApiSessions = recentPage.sessions;
    gtdTree?.setNoteSessions(noteSessions);
    notesTree?.setSessions(noteSessions);
    notesTree?.setProjectDisplayName((projectPath) => tree.getProjectDisplayName(projectPath));
    notesTree?.refresh();
    gtdTree?.refresh();
    onDidChangeSessionsEmitter?.fire();
    backgroundAutoRename?.scheduleScan(catalog.dbPath);
    scheduleUnifiedSearchIndexSync(() => notifySearchPanelIndexUpdated(), 1200);
    if (currentShowToast) {
      const totalVisible = await queryVisibleSessionCount(catalog.dbPath);
      vscode.window.showInformationMessage(t("notification.syncedCliSessions", totalVisible));
    }
  } catch (error) {
    tree.setData([], [formatError(error)]);
    gtdTree?.setNoteSessions([]);
    gtdTree?.setData([], [formatError(error)]);
    notesTree?.setSessions([]);
    notesTree?.refresh();
    vscode.window.showErrorMessage(t("notification.refreshFailed", formatError(error)));
  }
  currentShowToast = refreshPendingToast;
  } while (refreshPending);
  } finally {
    if (refreshInFlight === run) {
      refreshInFlight = undefined;
    }
  }
  });
  refreshInFlight = run;
  await run;
}

let refreshAcpChatsInFlight: Promise<void> | undefined;
let refreshAcpChatsPending = false;
let refreshAcpChatsPendingToast = false;

async function refreshAcpChats(acpTree: AcpChatTreeProvider, showToast: boolean): Promise<void> {
  if (refreshAcpChatsInFlight) {
    refreshAcpChatsPending = true;
    refreshAcpChatsPendingToast = refreshAcpChatsPendingToast || showToast;
    return refreshAcpChatsInFlight;
  }
  let run: Promise<void> | undefined;
  run = Promise.resolve().then(async (): Promise<void> => {
    try {
      let currentShowToast = showToast;
      do {
        refreshAcpChatsPending = false;
        refreshAcpChatsPendingToast = false;
        try {
          const records = await loadAcpRecords(panelHomeFromConfig());
          acpTree.setData(records);
          if (currentShowToast) {
            vscode.window.showInformationMessage(t("notification.loadedAcpChats", records.length));
          }
        } catch (error) {
          acpTree.setData([], [formatError(error)]);
          vscode.window.showErrorMessage(t("notification.acpRefreshFailed", formatError(error)));
        }
        currentShowToast = refreshAcpChatsPendingToast;
      } while (refreshAcpChatsPending);
    } finally {
      if (refreshAcpChatsInFlight === run) {
        refreshAcpChatsInFlight = undefined;
      }
    }
  });
  refreshAcpChatsInFlight = run;
  await run;
}

function buildHistoryLoadOptions(
  config: vscode.WorkspaceConfiguration
): HistoryLoadOptions {
  return {
    panelHome: panelHomeFromConfig(),
    pluginSettings: resolvePluginSettings(providerRegistry, (key) => config.get(key))
  };
}

async function searchAndOpen(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  refreshTree: () => Promise<void>,
  acpChatManager: AcpChatManager
): Promise<void> {
  await searchAndOpenSessions(context, tree, refreshTree, acpChatManager);
  void refresh(tree, false);
}

async function autoRenameSessionCommand(
  tree: SessionTreeProvider,
  nodeOrSession: unknown,
  context: vscode.ExtensionContext,
  refreshTree: () => Promise<void>,
  acpTree?: AcpChatTreeProvider,
  acpChatManager?: AcpChatManager
): Promise<void> {
  const session = resolveSession(tree, nodeOrSession);
  if (!session) {
    return;
  }

  const refreshAfterAutoRename = async () => {
    if (session.provider === "chat") {
      if (acpTree) {
        await refreshAcpChats(acpTree, false);
      }
      await acpChatManager?.refreshExternalStore();
      tree.refresh();
      gtdTree?.refresh();
      await Promise.all([refreshSessionSearchPanel(), refreshSessionManagerPanel()]);
      return;
    }
    await refreshTree();
  };

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: t("progress.autoRenamingSession"),
      cancellable: false
    },
    async () => {
      await runAutoRename(session, tree, refreshAfterAutoRename, context);
    }
  );
}

async function renameSessionCommand(
  tree: SessionTreeProvider,
  nodeOrSession: unknown,
  _context?: vscode.ExtensionContext,
  acpTree?: AcpChatTreeProvider
): Promise<void> {
  const session = resolveSession(tree, nodeOrSession);
  if (!session) {
    return;
  }

  const isAcp = session.provider === "chat";
  const canReset = !isAcp && Boolean(session.titleOverridden);
  const newTitle = await vscode.window.showInputBox({
    title: isAcp ? t("dialog.renameAcpChatTitle") : t("dialog.renameSessionTitle"),
    prompt: isAcp
      ? t("dialog.renameAcpChatPrompt")
      : canReset
        ? t("dialog.renameSessionPromptWithReset")
        : t("dialog.renameSessionPrompt"),
    value: session.title,
    validateInput: canReset
      ? undefined
      : (value) => (value.trim() ? undefined : t("dialog.renameSessionValidateEmpty"))
  });

  if (newTitle === undefined) {
    return;
  }

  try {
    if (canReset && !newTitle.trim()) {
      await resetSessionTitleWithCatalog(session);
      await refresh(tree, false);
      await Promise.all([
        refreshSessionSearchPanel(),
        refreshSessionManagerPanel(),
        refreshSessionPreviewPanel()
      ]);
      vscode.window.showInformationMessage(t("notification.sessionTitleRestored"));
      return;
    }

    await renameSessionWithCatalog(session, newTitle, loadRenameHomes());
    if (isAcp) {
      if (acpTree) {
        await refreshAcpChats(acpTree, false);
      }
      tree.refresh();
      gtdTree?.refresh();
      await Promise.all([
        refreshSessionSearchPanel(),
        refreshSessionManagerPanel(),
        refreshSessionPreviewPanel()
      ]);
      vscode.window.showInformationMessage(t("notification.acpChatRenamed"));
    } else {
      await refresh(tree, false);
      await Promise.all([
        refreshSessionSearchPanel(),
        refreshSessionManagerPanel(),
        refreshSessionPreviewPanel()
      ]);
      vscode.window.showInformationMessage(t("notification.sessionRenamed"));
    }
  } catch (error) {
    vscode.window.showErrorMessage(t("notification.renameFailed", formatError(error)));
  }
}

async function archiveSessionCommand(tree: SessionTreeProvider, nodeOrSession: unknown): Promise<void> {
  const session =
    resolveSession(tree, nodeOrSession) ??
    (await resolveSessionFromArgument(tree, nodeOrSession));
  if (!session) {
    return;
  }

  try {
    const catalog = loadCatalogSettings();
    await archiveSessionsInCatalog(catalog.dbPath, [session]);
    await refresh(tree, false);
    await Promise.all([refreshSessionSearchPanel(), refreshSessionManagerPanel()]);
    vscode.window.showInformationMessage(t("notification.sessionArchived"));
  } catch (error) {
    vscode.window.showErrorMessage(t("notification.archiveFailed", formatError(error)));
  }
}

async function unarchiveSessionCommand(tree: SessionTreeProvider, nodeOrSession: unknown): Promise<void> {
  const session =
    resolveSession(tree, nodeOrSession) ??
    (await resolveSessionFromArgument(tree, nodeOrSession));
  if (!session) {
    return;
  }

  try {
    const catalog = loadCatalogSettings();
    await unarchiveSessionsInCatalog(catalog.dbPath, [session]);
    await refresh(tree, false);
    await Promise.all([refreshSessionSearchPanel(), refreshSessionManagerPanel()]);
    vscode.window.showInformationMessage(t("notification.sessionUnarchived"));
  } catch (error) {
    vscode.window.showErrorMessage(t("notification.unarchiveFailed", formatError(error)));
  }
}

async function resolveSessionFromArgument(tree: SessionTreeProvider, value: unknown): Promise<AgentSession | undefined> {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const provider = (value as { provider?: AgentProvider }).provider;
  const id = (value as { id?: string }).id;
  if (!provider || !id) {
    return undefined;
  }
  return resolveSessionById(tree, provider, id);
}

async function openResolvedSession(
  session: AgentSession,
  context: vscode.ExtensionContext | undefined,
  acpChatManager: AcpChatManager
): Promise<void> {
  if (session.provider === "chat") {
    await openAcpChatById(session.id, acpChatManager);
    return;
  }
  const acpRecord = await findAcpRecordByNativeSession(panelHomeFromConfig(), session.provider, session.id);
  if (acpRecord) {
    acpChatManager.open(acpRecord);
    return;
  }
  await openSessionResume(session, context);
}

async function openAcpChatById(chatId: string, acpChatManager: AcpChatManager): Promise<void> {
  const record = await getAcpRecordByIdOrSessionId(panelHomeFromConfig(), chatId);
  if (!record) {
    vscode.window.showWarningMessage(t("notification.acpChatNotFound"));
    return;
  }
  acpChatManager.open(record);
}

async function openNewChatSession(
  acpTree: AcpChatTreeProvider,
  cliTree: SessionTreeProvider,
  node: unknown,
  acpChatManager: AcpChatManager,
  extensionUri?: vscode.Uri,
  explicitProvider?: AcpAgentProvider
): Promise<void> {
  const projectPath =
    acpTree.getProjectFromNode(node) ?? cliTree.getProjectFromNode(node) ?? (await pickWorkspaceProject());
  if (!projectPath) {
    return;
  }

  const provider = explicitProvider ?? (await pickAcpAgentProvider(extensionUri));
  if (!provider) {
    return;
  }

  const record = await createAcpChatSession(projectPath, provider);
  acpChatManager.open(record);
  await refreshAcpChats(acpTree, false);
  cliTree.refresh();
  gtdTree?.refresh();
}

async function newSessionFromEditor(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider | undefined,
  acpTree: AcpChatTreeProvider,
  acpChatManager: AcpChatManager
): Promise<void> {
  const config = vscode.workspace.getConfiguration("agentResume");
  const provider = resolveEditorNewSessionProvider(config.get<string>("editorNewSessionProvider"));
  const projectPath = await resolveProjectForNewSession();
  if (!projectPath) {
    return;
  }

  if (isAcpEditorProvider(provider)) {
    const requested = provider.startsWith("acp:") ? provider.slice(4) : undefined;
    const acpProvider =
      requested && isValidAcpProvider(requested)
        ? (requested as AcpAgentProvider)
        : await pickAcpAgentProvider(context.extensionUri);
    if (!acpProvider) {
      return;
    }

    const record = await createAcpChatSession(projectPath, acpProvider);
    acpChatManager.open(record);
    await refreshAcpChats(acpTree, false);
    tree?.refresh();
    gtdTree?.refresh();
    return;
  }

  openNewSessionTerminal(provider, projectPath, context);
}

async function newAgentHere(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider | undefined,
  acpTree: AcpChatTreeProvider,
  acpChatManager: AcpChatManager,
  arg?: unknown
): Promise<void> {
  const terminalArg = asTerminal(arg);
  const editor = terminalArg ? undefined : resolveEditorFromArg(arg);
  const terminal = terminalArg ?? (editor ? undefined : vscode.window.activeTerminal);
  const editorParts = editor ? editorSelectionParts(editor) : undefined;
  const terminalText =
    !editorParts && terminal ? (await readTerminalText(terminal))?.trim() : undefined;

  const target = await pickNewSessionTarget(context.extensionUri);
  if (!target) {
    return;
  }

  const projectPath = await resolveProjectForNewAgent(terminal);
  if (!projectPath) {
    return;
  }

  const initialText = editorParts
    ? formatEditorSelection(editorParts, projectPath)
    : terminalText && terminal
      ? buildTerminalSelectionText(terminal.name, terminalText)
      : undefined;

  if (target === "acp") {
    const provider = await pickAcpAgentProvider(context.extensionUri);
    if (!provider) {
      return;
    }
    const record = await createAcpChatSession(projectPath, provider);
    acpChatManager.open(record);
    if (initialText) {
      await acpChatManager.insertDraft(record.id, initialText);
    }
    await refreshAcpChats(acpTree, false);
    tree?.refresh();
    gtdTree?.refresh();
    return;
  }

  if (target === "codexApp") {
    if (initialText) {
      await vscode.env.clipboard.writeText(initialText);
      vscode.window.showInformationMessage(t("notification.selectionCopiedForNewAgent"));
    }
    openCodexAppProject(projectPath);
    return;
  }

  if (target === "ghostty") {
    if (initialText) {
      await vscode.env.clipboard.writeText(initialText);
      vscode.window.showInformationMessage(t("notification.selectionCopiedForNewAgent"));
    }
    await openProjectInGhostty(projectPath);
    return;
  }

  openNewSessionTerminal(target, projectPath, context, initialText);
}

function asTerminal(value: unknown): vscode.Terminal | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const candidate = value as Partial<vscode.Terminal>;
  return typeof candidate.name === "string" && typeof candidate.sendText === "function"
    ? (candidate as vscode.Terminal)
    : undefined;
}

async function resolveProjectForNewAgent(
  terminal?: vscode.Terminal
): Promise<string | undefined> {
  const cwd = terminal ? terminalProjectPath(terminal) : undefined;
  if (cwd) {
    return cwd;
  }

  const editor = vscode.window.activeTextEditor;
  if (editor) {
    const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (folder) {
      return folder.uri.fsPath;
    }
  }

  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder) {
    return folder.uri.fsPath;
  }

  return pickWorkspaceProject();
}

async function resolveProjectForNewSession(): Promise<string | undefined> {
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (folder) {
      return folder.uri.fsPath;
    }
  }

  return pickWorkspaceProject();
}

async function openLongChatSession(
  tree: SessionTreeProvider,
  acpTree: AcpChatTreeProvider,
  acpChatManager: AcpChatManager
): Promise<void> {
  const record = await findOrCreateLongChatSession();
  try {
    const dbPath = loadCatalogSettings().dbPath;
    const projectPath = longChatWorkspacePath(panelHomeFromConfig());
    await setProjectAliasInCatalog(dbPath, projectPath, "Long Chat");
  } catch {
    // Alias is cosmetic; the chat still opens.
  }
  acpChatManager.open(record);
  await refreshAcpChats(acpTree, false);
  tree.refresh();
  gtdTree?.refresh();
}

async function newSession(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  acpTree: AcpChatTreeProvider,
  acpChatManager: AcpChatManager,
  node?: unknown,
  acpProvider?: unknown
): Promise<void> {
  if (node instanceof vscode.Uri) {
    await newSessionFromEditor(context, tree, acpTree, acpChatManager);
    return;
  }
  if (node !== undefined || typeof acpProvider === "string") {
    const explicitProvider =
      typeof acpProvider === "string" && isValidAcpProvider(acpProvider) ? (acpProvider as AcpAgentProvider) : undefined;
    await openNewChatSession(acpTree, tree, node, acpChatManager, context.extensionUri, explicitProvider);
    return;
  }
  await newSessionInCurrentWorkspace(context, tree, acpTree, acpChatManager);
}

async function newSessionInCurrentWorkspace(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  acpTree: AcpChatTreeProvider,
  acpChatManager: AcpChatManager
): Promise<void> {
  const target = await pickNewSessionTarget(context.extensionUri);
  if (!target) {
    return;
  }

  const projectPath = await pickWorkspaceProject();
  if (!projectPath) {
    return;
  }

  if (target === "acp") {
    const acpProvider = await pickAcpAgentProvider(context.extensionUri);
    if (!acpProvider) {
      return;
    }
    const record = await createAcpChatSession(projectPath, acpProvider);
    acpChatManager.open(record);
    await refreshAcpChats(acpTree, false);
    tree.refresh();
    gtdTree?.refresh();
    return;
  }

  if (target === "codexApp") {
    openCodexAppProject(projectPath);
    return;
  }

  if (target === "ghostty") {
    await openProjectInGhostty(projectPath);
    return;
  }

  openNewSessionTerminal(target, projectPath, context);
}

function stripCodiconPrefix(label: string): string {
  return label.replace(/^\$\([^)]+\)\s*/, "");
}

async function pickNewSessionTarget(extensionUri?: vscode.Uri): Promise<NewSessionTarget | undefined> {
  const pluginItems: Array<vscode.QuickPickItem & { provider: NewSessionTarget }> = providerRegistry
    .newSessionPlugins()
    .map((plugin) => {
      const { manifest } = plugin;
      const description = manifest.quickpickDescriptionKey
        ? t(manifest.quickpickDescriptionKey)
        : manifest.quickpickDescription;
      return {
        label: stripCodiconPrefix(manifest.quickpickLabelKey ? t(manifest.quickpickLabelKey) : manifest.label),
        ...(description ? { description } : {}),
        iconPath: agentIconPath(extensionUri, manifest.id as AgentProvider),
        provider: manifest.id as NewSessionTarget
      };
    });
  const picked = await vscode.window.showQuickPick<vscode.QuickPickItem & { provider: NewSessionTarget }>(
    [
      {
        label: stripCodiconPrefix(t("quickpick.newSessionAcpLabel")),
        description: t("quickpick.newSessionAcpDescription"),
        iconPath: new vscode.ThemeIcon("comment-discussion"),
        provider: "acp" as const
      },
      ...pluginItems,
      {
        label: stripCodiconPrefix(t("quickpick.newSessionCodexAppLabel")),
        description: t("quickpick.newSessionCodexAppDescription"),
        iconPath: agentIconPath(extensionUri, "codex"),
        provider: "codexApp" as const
      },
      {
        label: t("quickpick.newSessionGhosttyLabel"),
        description: t("quickpick.newSessionGhosttyDescription"),
        provider: "ghostty" as const
      }
    ],
    {
      title: t("quickpick.newSessionTitle"),
      placeHolder: t("quickpick.newSessionPlaceHolder")
    }
  );

  return picked?.provider;
}

async function pickWorkspaceProject(): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (!folders.length) {
    vscode.window.showWarningMessage(t("warning.openWorkspaceBeforeNewSession"));
    return undefined;
  }

  if (folders.length === 1) {
    return folders[0].uri.fsPath;
  }

  const picked = await vscode.window.showQuickPick(
    folders.map((folder) => ({
      label: basenameOrPath(folder.uri.fsPath),
      description: compactPath(folder.uri.fsPath),
      projectPath: folder.uri.fsPath
    })),
    {
      title: t("quickpick.workspaceFolderTitle"),
      placeHolder: t("quickpick.workspaceFolderPlaceHolder")
    }
  );

  return picked?.projectPath;
}

async function openSessionInGhostty(tree: SessionTreeProvider, nodeOrSession: unknown): Promise<void> {
  const resolution = await resolveOpenFolderSession(tree, nodeOrSession);
  if (resolution.kind !== "session") {
    return;
  }

  await openInGhostty(resolution.session);
}

async function openSessionInHerdr(
  tree: SessionTreeProvider,
  nodeOrSession: unknown,
  context: vscode.ExtensionContext
): Promise<void> {
  const session = resolveSession(tree, nodeOrSession);
  if (!session) {
    return;
  }

  await openHerdrResume(session, context);
}

function runHerdrSessionAction(
  tree: SessionTreeProvider,
  nodeOrSession: unknown,
  action: (session: AgentSession) => Promise<boolean>
): void {
  const session = resolveSession(tree, nodeOrSession);
  if (!session) {
    return;
  }

  void action(session);
}

function openSessionInCodexApp(tree: SessionTreeProvider, nodeOrSession: unknown): void {
  const session = resolveSession(tree, nodeOrSession);
  if (!session) {
    return;
  }

  if (session.provider !== "codex") {
    vscode.window.showWarningMessage(t("warning.codexAppOnlyForCodex"));
    return;
  }

  void openCodexAppResumeTerminal(session);
}

async function openSessionInClaudeCodePanel(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  nodeOrSession: unknown
): Promise<void> {
  const session = resolveSession(tree, nodeOrSession);
  if (!session) {
    return;
  }

  if (session.provider !== "claude") {
    vscode.window.showWarningMessage(t("warning.claudePanelOnlyForClaude"));
    return;
  }

  await openClaudeCodePanelResumeFlow(session, context);
}

async function openSessionInCodexIdePanel(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  nodeOrSession: unknown
): Promise<void> {
  const session = resolveSession(tree, nodeOrSession);
  if (!session) {
    return;
  }

  if (session.provider !== "codex") {
    vscode.window.showWarningMessage(t("warning.codexIdePanelOnlyForCodex"));
    return;
  }

  await openCodexIdePanelResumeFlow(session, context);
}

async function openFolder(tree: SessionTreeProvider, node: unknown): Promise<void> {
  const projectPath = tree.getProjectFromNode(node);
  if (!projectPath) {
    return;
  }

  await vscode.commands.executeCommand("vscode.openFolder", projectUri(projectPath), true);
}

function openProjectInTerminal(tree: SessionTreeProvider, node: unknown): void {
  const projectPath = tree.getProjectFromNode(node);
  if (!projectPath) {
    return;
  }

  const openNative = (): void => {
    const terminal = vscode.window.createTerminal({
      name: basenameOrPath(projectPath),
      cwd: projectUri(projectPath),
      location: vscode.TerminalLocation.Panel
    });
    terminal.show();
  };

  if (resumeTerminalSetting() === "webview") {
    const options = {
      key: `project:${projectPath}`,
      title: basenameOrPath(projectPath),
      cwd: projectPath,
      projectPath,
      onFallbackToNative: openNative
    };
    terminalPanelViewProvider.openLocal(options);
    return;
  }

  openNative();
}

type OpenFolderResumeStatus = "opened" | "empty" | "cancelled";

async function openFolderAndResume(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  nodeOrSession: unknown
): Promise<OpenFolderResumeStatus> {
  const resolution = await resolveOpenFolderSession(tree, nodeOrSession);
  if (resolution.kind === "empty") {
    return "empty";
  }
  if (resolution.kind === "cancelled") {
    return "cancelled";
  }
  const session = resolution.kind === "session" ? resolution.session : undefined;
  const projectPath =
    resolution.kind === "session" ? resolution.session.projectPath : resolution.projectPath;

  let pendingOptions: { claudePanel?: boolean; codexPanel?: boolean } | undefined;
  if (session?.provider === "claude" && shouldResumeClaudeInPanel()) {
    pendingOptions = { claudePanel: true };
  } else if (session?.provider === "codex" && shouldResumeCodexInIdePanel()) {
    pendingOptions = { codexPanel: true };
  }

  if (session) {
    await storePendingResume(context, session, pendingOptions);
  }
  const transferGroupKey =
    explicitTerminalTransferGroupKey(nodeOrSession) ??
    (await resolveTerminalProjectGroup(loadCatalogSettings().dbPath, projectPath))?.key;
  const terminalTransfer = transferGroupKey
    ? await storePendingTerminalTransfer(context, projectPath, transferGroupKey)
    : undefined;
  const transferWatcher = terminalTransfer ? watchTerminalTransferAck(context, terminalTransfer) : undefined;
  try {
    await vscode.commands.executeCommand("vscode.openFolder", projectUri(projectPath), true);
  } catch (error) {
    transferWatcher?.dispose();
    if (terminalTransfer) {
      await discardPendingTerminalTransfer(context, terminalTransfer.id);
    }
    throw error;
  }
  return "opened";
}

function openNewSession(
  tree: SessionTreeProvider,
  node: unknown,
  provider: AgentProvider,
  context: vscode.ExtensionContext
): void {
  const projectPath = tree.getProjectFromNode(node);
  if (!projectPath) {
    return;
  }

  openNewSessionTerminal(provider, projectPath, context);
}

function openNewCodexAppSession(tree: SessionTreeProvider, node: unknown): void {
  const projectPath = tree.getProjectFromNode(node);
  if (!projectPath) {
    return;
  }

  openCodexAppProject(projectPath);
}

type OpenFolderSessionResolution =
  | { kind: "session"; session: AgentSession }
  | { kind: "project"; projectPath: string }
  | { kind: "empty" }
  | { kind: "cancelled" };

async function resolveOpenFolderSession(
  tree: SessionTreeProvider,
  nodeOrSession: unknown
): Promise<OpenFolderSessionResolution> {
  const session = resolveSession(tree, nodeOrSession);
  if (session) {
    return { kind: "session", session };
  }

  const projectSessions = await tree.loadProjectSessionsFromNode(nodeOrSession, 200);
  if (!projectSessions.length) {
    const projectPath = tree.getProjectFromNode(nodeOrSession);
    return projectPath ? { kind: "project", projectPath } : { kind: "empty" };
  }
  const latest = projectSessions.reduce((best, current) =>
    current.updatedAt > best.updatedAt ? current : best
  );
  return { kind: "session", session: latest };
}

function applyProjectAndGtdResolvers(
  tree: SessionTreeProvider,
  acpTree: AcpChatTreeProvider,
  gtdTreeProvider: GtdTreeProvider
): void {
  const aliasResolver = (projectPath: string) =>
    projectAliasStore?.get(projectPath) ?? getHerdrSessionTracker()?.getSpaceNameForFolder(projectPath);

  const gtdResolver = (session: AgentSession) => {
    const status = sessionGtdStore?.get(session);
    return status ? gtdStatusLabel(status) : undefined;
  };
  // One batched assignment fires onDidChangeTreeData once instead of six times.
  tree.setTreeResolvers({
    projectAliasResolver: aliasResolver,
    gtdStatusResolver: gtdResolver,
    gtdRawStatusResolver: (session) => sessionGtdStore?.get(session),
    hasSessionNoteResolver: (session) => notesStore?.hasSessionNote(session) ?? false,
    hasProjectNoteResolver: (projectPath) => notesStore?.hasProjectNote(projectPath) ?? false,
    runtimeStatusResolver: (session) => activeSessionStatusService?.resolve(session)
  });
  acpTree.setProjectAliasResolver(aliasResolver);
  acpTree.setRuntimeStatusResolver((chatId) => activeSessionStatusService?.resolveAcpRecord(chatId));
  gtdTreeProvider.setSessionTreeOptions(tree.getSessionTreeItemOptions());
}

function refreshNotesUi(tree: SessionTreeProvider, reload = false): void {
  const run = async () => {
    if (reload) {
      await notesStore?.reload();
    }
    tree.refresh();
    gtdTree?.refresh();
    notesTree?.refresh();
    scheduleUnifiedSearchIndexSync(() => notifySearchPanelIndexUpdated(), 400);
    await refreshSessionSearchPanel();
  };
  void run();
}

async function setSessionGtdStatusCommand(
  tree: SessionTreeProvider,
  nodeOrSession: unknown
): Promise<void> {
  const session = resolveSession(tree, nodeOrSession);
  if (!session || !sessionGtdStore) {
    return;
  }

  const current = sessionGtdStore.get(session);
  const picked = await vscode.window.showQuickPick<
    { label: string; description?: string; status?: GtdStatus }
  >(
    [
      ...GTD_STATUSES.map((status) => ({
        label: gtdStatusLabel(status),
        description: current === status ? t("dialog.setGtdStatusCurrent") : undefined,
        status
      })),
      { label: t("menu.session.clearGtdStatus") }
    ],
    {
      title: t("dialog.setGtdStatusTitle"),
      placeHolder: t("dialog.setGtdStatusPlaceholder")
    }
  );

  if (!picked) {
    return;
  }

  if (!picked.status) {
    await sessionGtdStore.clear(session);
    tree.refresh();
    gtdTree?.refresh();
    await refreshSessionSearchPanel();
    await refreshSessionManagerPanel();
    vscode.window.showInformationMessage(t("notification.gtdStatusCleared"));
    return;
  }

  await sessionGtdStore.set(session, picked.status);
  tree.refresh();
  gtdTree?.refresh();
  await refreshSessionSearchPanel();
  await refreshSessionManagerPanel();
  vscode.window.showInformationMessage(t("notification.gtdStatusSet", gtdStatusLabel(picked.status)));
}

async function clearDoneGtdStatusCommand(tree: SessionTreeProvider): Promise<void> {
  if (!sessionGtdStore || !gtdTree) {
    return;
  }

  const projectFilter = gtdTree.getProjectFilter();
  const { sessionCount, noteCount, total } = await gtdTree.getStatusBreakdown("done");
  if (total <= 0) {
    return;
  }

  const clearButton = t("dialog.buttonClear");
  const message = projectFilter
    ? t("dialog.clearDoneGtdConfirmFiltered", total)
    : t("dialog.clearDoneGtdConfirm", total);
  const confirm = await vscode.window.showWarningMessage(message, { modal: true }, clearButton);
  if (confirm !== clearButton) {
    return;
  }

  if (sessionCount > 0) {
    await sessionGtdStore.clearByStatus("done", projectFilter);
  }
  if (noteCount > 0 && notesStore) {
    const doneNoteIds = gtdTree.getActiveNotesForStatus("done").map((note) => note.noteId);
    if (doneNoteIds.length > 0) {
      await notesStore.clearNotesGtdStatus(doneNoteIds);
    }
  }
  gtdTree.clearStatusCache("done");
  tree.refresh();
  gtdTree.refresh();
  notesTree?.refresh();
  scheduleUnifiedSearchIndexSync(() => notifySearchPanelIndexUpdated(), 400);
  await Promise.all([refreshSessionSearchPanel(), refreshSessionManagerPanel()]);
  vscode.window.showInformationMessage(t("notification.gtdStatusClearedCount", total));
}

function resolveSession(tree: SessionTreeProvider, nodeOrSession: unknown): AgentSession | undefined {
  const fromNode = tree.getSessionFromNode(nodeOrSession) ?? gtdTree?.getSessionFromNode(nodeOrSession);
  if (fromNode) {
    return fromNode;
  }

  if (isAgentSession(nodeOrSession)) {
    const matched =
      tree
        .getSessions()
        .find((s) => s.provider === nodeOrSession.provider && s.id === nodeOrSession.id) ??
      tree
        .getArchivedSessions()
        .find((s) => s.provider === nodeOrSession.provider && s.id === nodeOrSession.id) ??
      recentApiSessions.find((s) => s.provider === nodeOrSession.provider && s.id === nodeOrSession.id);
    return matched ?? nodeOrSession;
  }

  return undefined;
}

function isAgentSession(value: unknown): value is AgentSession {
  return Boolean(
    value &&
      typeof value === "object" &&
      "provider" in value &&
      typeof value.provider === "string" &&
      providerRegistry.has(value.provider) &&
      "id" in value
  );
}

async function archiveProjectCommand(tree: SessionTreeProvider, node: unknown): Promise<void> {
  const target = resolveProjectArchiveTarget(tree, node);
  if (!target) {
    return;
  }

  const archiveButton = t("dialog.buttonArchive");
  const confirm = await vscode.window.showWarningMessage(
    t("dialog.archiveProjectConfirm", tree.getProjectDisplayName(target.projectPath)),
    { modal: true },
    archiveButton
  );
  if (confirm !== archiveButton) {
    return;
  }

  try {
    const catalog = loadCatalogSettings();
    await archiveProjectInCatalog(catalog.dbPath, target.projectId ?? target.projectPath);
    await refresh(tree, false);
    await Promise.all([refreshSessionSearchPanel(), refreshSessionManagerPanel()]);
    vscode.window.showInformationMessage(t("notification.projectArchived"));
  } catch (error) {
    vscode.window.showErrorMessage(t("notification.archiveFailed", formatError(error)));
  }
}

async function unarchiveProjectCommand(tree: SessionTreeProvider, node: unknown): Promise<void> {
  const target = resolveProjectArchiveTarget(tree, node);
  if (!target) {
    return;
  }

  try {
    const catalog = loadCatalogSettings();
    await unarchiveProjectInCatalog(catalog.dbPath, target.projectId ?? target.projectPath);
    await refresh(tree, false);
    await Promise.all([refreshSessionSearchPanel(), refreshSessionManagerPanel()]);
    vscode.window.showInformationMessage(t("notification.projectUnarchived"));
  } catch (error) {
    vscode.window.showErrorMessage(t("notification.unarchiveFailed", formatError(error)));
  }
}

function resolveProjectArchiveTarget(
  tree: SessionTreeProvider,
  node: unknown
): { projectPath: string; projectId?: string } | undefined {
  if (node && typeof node === "object" && "kind" in node && (node as { kind?: unknown }).kind === "project") {
    const projectNode = node as { projectPath?: string; projectId?: string };
    if (projectNode.projectPath) {
      return { projectPath: projectNode.projectPath, projectId: projectNode.projectId };
    }
  }
  const projectPath = tree.getProjectFromNode(node);
  return projectPath ? { projectPath } : undefined;
}

async function favoriteProject(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  node: unknown
): Promise<void> {
  const projectPath = tree.getProjectFromNode(node);
  if (!projectPath) {
    return;
  }

  const favorites = await addFavoriteProject(context, projectPath);
  tree.setFavoriteProjects(favorites);
  vscode.window.showInformationMessage(t("notification.projectAddedToFavorites"));
}

async function unfavoriteProject(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  node: unknown
): Promise<void> {
  const projectPath = tree.getProjectFromNode(node);
  if (!projectPath) {
    return;
  }

  const favorites = await removeFavoriteProject(context, projectPath);
  tree.setFavoriteProjects(favorites);
  vscode.window.showInformationMessage(t("notification.projectRemovedFromFavorites"));
}

async function setProjectAliasCommand(
  tree: SessionTreeProvider,
  acpTree: AcpChatTreeProvider,
  node: unknown
): Promise<void> {
  const projectPath = tree.getProjectFromNode(node);
  if (!projectPath || !projectAliasStore) {
    return;
  }

  const nextAlias = await vscode.window.showInputBox({
    title: t("dialog.setProjectAliasTitle"),
    prompt: t("dialog.setProjectAliasPrompt"),
    placeHolder: t("dialog.setProjectAliasPlaceholder"),
    value: projectAliasStore.get(projectPath) ?? ""
  });

  if (nextAlias === undefined) {
    return;
  }

  await projectAliasStore.set(projectPath, nextAlias);
  const trimmedAlias = nextAlias.trim();
  if (trimmedAlias) {
    const tracker = getHerdrSessionTracker();
    const space = tracker?.getSpaceByFolder(projectPath);
    if (space?.id) {
      const bridgeApi = tracker?.getBridgeApi();
      if (bridgeApi) {
        void bridgeApi.renameSpace(space.id, trimmedAlias).catch(() => undefined);
      } else if (tracker?.herdrApp.isAvailable()) {
        void tracker.herdrApp.doCommand("space.rename", { id: space.id, name: trimmedAlias }).catch(() => undefined);
      }
    }
  }
  tree.refresh();
  acpTree.refresh();
  gtdTree?.refresh();
  notesTree?.refresh();
  await refreshSessionSearchPanel();
  await refreshSessionManagerPanel();
  vscode.window.showInformationMessage(
    trimmedAlias ? t("notification.projectAliasSet") : t("notification.projectAliasCleared")
  );
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function acpRecordToAgentSession(record: AcpSessionRecord): AgentSession {
  return {
    provider: "chat",
    id: record.id,
    title: record.title,
    projectPath: record.projectPath,
    updatedAt: record.updatedAt,
    messageCount: record.messageCount,
    source: "acp",
    acpProvider: record.provider,
    model: record.provider
  };
}

async function renameAcpChatCommand(
  acpTree: AcpChatTreeProvider,
  nodeOrRecord: unknown,
  refreshAcpTree: () => Promise<void>
): Promise<void> {
  const record = acpTree.getRecordFromNode(nodeOrRecord);
  if (!record) {
    return;
  }

  const nextTitle = await vscode.window.showInputBox({
    title: t("dialog.renameAcpChatTitle"),
    value: record.title,
    prompt: t("dialog.renameAcpChatPrompt"),
    validateInput: (value) => (value.trim() ? undefined : t("dialog.renameSessionValidateEmpty"))
  });
  if (!nextTitle) {
    return;
  }

  try {
    await renameSessionWithCatalog(acpRecordToAgentSession(record), nextTitle, loadRenameHomes());
    await refreshAcpTree();
    vscode.window.showInformationMessage(t("notification.acpChatRenamed"));
  } catch (error) {
    vscode.window.showErrorMessage(t("notification.renameFailed", formatError(error)));
  }
}

async function setProjectSortMode(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  node: unknown,
  mode: ProjectSessionSortMode
): Promise<void> {
  const projectPath = tree.getProjectFromNode(node);
  if (!projectPath) {
    return;
  }

  await setProjectSessionSortMode(context, projectPath, mode);
  tree.setProjectSessionSortMode((pathValue) => getProjectSessionSortMode(context, pathValue));
  vscode.window.showInformationMessage(t("notification.sessionsSortedBy", sortModeLabel(mode)));
}

function sortModeLabel(mode: ProjectSessionSortMode): string {
  switch (mode) {
    case "updatedAsc":
      return t("tree.sortModeUpdatedAsc");
    case "titleAsc":
      return t("tree.sortModeTitleAsc");
    case "titleDesc":
      return t("tree.sortModeTitleDesc");
    case "updatedDesc":
    default:
      return t("tree.sortModeUpdatedDesc");
  }
}
