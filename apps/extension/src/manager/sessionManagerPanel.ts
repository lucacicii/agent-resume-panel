import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  loadCatalogSettings,
  queryFilteredSessionsPage,
  queryGtdCountsFromCatalog,
  queryManagerStats,
  querySessionsByKeys
} from "../catalog";
import { resolveSessionById } from "../catalog/resolve";
import { AgentSession, HistoryLoadOptions } from "../history/types";
import { exportCatalogWithTranscripts } from "../catalog/transcript/export";
import { archiveSessionsInCatalog, unarchiveSessionsInCatalog } from "../catalog/mutations";
import { CatalogArchiveScope } from "../catalog/query";
import { t } from "../i18n";
import { getSessionManagerUiStrings } from "../webview/uiStrings";
import { getLlmOutputLanguage } from "../llm/config";
import { AcpChatManager } from "../acp/acpChatManager";
import { panelHomeFromConfig } from "../acp/config";
import { findAcpRecordByNativeSession, getAcpRecordByIdOrSessionId } from "../acp/store";
import { openSessionResume } from "../terminal/resumeTerminal";
import { GTD_STATUSES } from "../catalog/gtd";
import { gtdStatusLabel } from "../gtd/gtdTree";
import {
  buildSessionSubtitle,
  enrichSearchSessionItem,
  enrichSessionsWithTreeSummaries,
  SessionTreeProvider
} from "../tree/sessionTree";
import { relativeTime } from "../util/relativeTime";
import { buildWebviewAgentIconMap } from "../icons/agentIcons";

interface ManagerSessionPayload {
  provider: string;
  id: string;
  title: string;
  projectPath: string;
  projectName: string;
  updatedAtMs: number;
  updatedAtLabel: string;
  subtitle: string;
  gtdStatus?: string;
  gtdStatusLabel?: string;
  archived?: boolean;
}

interface ManagerStats {
  total: number;
  withSummary: number;
  archivedTotal: number;
  byProvider: Record<string, number>;
}

const WEBVIEW_ASSET_VERSION = "9";
const MANAGER_PAGE_SIZE = 50;
let managerPanel: vscode.WebviewPanel | undefined;
let activeManagerTree: SessionTreeProvider | undefined;
let activeManagerBuildLoadOptions: (() => HistoryLoadOptions) | undefined;
let activeManagerExtensionUri: vscode.Uri | undefined;
let activeManagerArchiveScope: CatalogArchiveScope = "active";
let activeManagerPageSize = MANAGER_PAGE_SIZE;

export async function openSessionManagerPanel(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  buildLoadOptions: () => HistoryLoadOptions,
  refreshTree: () => Promise<void>,
  acpChatManager?: AcpChatManager
): Promise<void> {
  const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;
  if (managerPanel) {
    activeManagerTree = tree;
    activeManagerBuildLoadOptions = buildLoadOptions;
    activeManagerExtensionUri = context.extensionUri;
    managerPanel.title = t("panel.sessionManagerTitle");
    managerPanel.reveal(column);
    await postManagerInit(managerPanel.webview, tree, buildLoadOptions, context.extensionUri);
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    "agentResume.sessionManager",
    t("panel.sessionManagerTitle"),
    column,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [
        vscode.Uri.joinPath(context.extensionUri, "media"),
        vscode.Uri.joinPath(context.extensionUri, "resources", "agents")
      ]
    }
  );

  attachSessionManagerPanel(panel, context, tree, buildLoadOptions, refreshTree, acpChatManager);
}

export async function restoreSessionManagerPanel(
  panel: vscode.WebviewPanel,
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  buildLoadOptions: () => HistoryLoadOptions,
  refreshTree: () => Promise<void>,
  acpChatManager?: AcpChatManager
): Promise<void> {
  if (managerPanel) {
    panel.dispose();
    return;
  }

  panel.title = t("panel.sessionManagerTitle");
  panel.webview.options = {
    enableScripts: true,
    localResourceRoots: [
      vscode.Uri.joinPath(context.extensionUri, "media"),
      vscode.Uri.joinPath(context.extensionUri, "resources", "agents")
    ]
  };
  attachSessionManagerPanel(panel, context, tree, buildLoadOptions, refreshTree, acpChatManager);
}

function attachSessionManagerPanel(
  panel: vscode.WebviewPanel,
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  buildLoadOptions: () => HistoryLoadOptions,
  refreshTree: () => Promise<void>,
  acpChatManager?: AcpChatManager
): void {
  managerPanel = panel;
  activeManagerTree = tree;
  activeManagerBuildLoadOptions = buildLoadOptions;
  activeManagerExtensionUri = context.extensionUri;
  managerPanel.iconPath = vscode.Uri.joinPath(context.extensionUri, "resources", "agent-resume.svg");

  managerPanel.webview.onDidReceiveMessage(async (message) => {
    if (message.type === "ready") {
      await postManagerInit(managerPanel!.webview, tree, buildLoadOptions, context.extensionUri, activeManagerArchiveScope);
      return;
    }

    if (message.type === "resync") {
      await refreshTree();
      await postManagerInit(managerPanel!.webview, tree, buildLoadOptions, context.extensionUri, activeManagerArchiveScope);
      return;
    }

    if (message.type === "queryPage") {
      await handleManagerQueryPage(managerPanel!.webview, tree, message);
      return;
    }
    if (message.type === "setArchiveScope") {
      activeManagerArchiveScope = normalizeArchiveScope(message.archiveScope);
      await postManagerInit(managerPanel!.webview, tree, buildLoadOptions, context.extensionUri, activeManagerArchiveScope);
      return;
    }
    if ((message.type === "archive" || message.type === "remove") && Array.isArray(message.items)) {
      await handleArchiveFromManager(message.items, refreshTree);
      await postManagerInit(managerPanel!.webview, tree, buildLoadOptions, context.extensionUri, activeManagerArchiveScope);
      return;
    }
    if (message.type === "unarchive" && Array.isArray(message.items)) {
      await handleUnarchiveFromManager(message.items, refreshTree);
      await postManagerInit(managerPanel!.webview, tree, buildLoadOptions, context.extensionUri, activeManagerArchiveScope);
      return;
    }

    if (message.type === "export") {
      await handleExportFromManager(message.items, refreshTree);
      return;
    }

    if (message.type === "resume" && message.provider && message.id) {
      const session = await resolveSessionById(tree, message.provider, message.id);
      if (session) {
        if (session.provider === "chat" && acpChatManager) {
          const record = await getAcpRecordByIdOrSessionId(panelHomeFromConfig(), session.id);
          if (record) {
            managerPanel?.dispose();
            acpChatManager.open(record);
          } else {
            vscode.window.showWarningMessage(t("notification.acpChatNotFound"));
          }
          return;
        }
        if (acpChatManager) {
          const acpRecord = await findAcpRecordByNativeSession(panelHomeFromConfig(), session.provider, session.id);
          if (acpRecord) {
            managerPanel?.dispose();
            acpChatManager.open(acpRecord);
            return;
          }
        }
        managerPanel?.dispose();
        void openSessionResume(session, context);
      }
    }
  });

  managerPanel.onDidDispose(() => {
    managerPanel = undefined;
    activeManagerTree = undefined;
    activeManagerBuildLoadOptions = undefined;
    activeManagerExtensionUri = undefined;
  });

  managerPanel.webview.html = getWebviewHtml(managerPanel.webview, context.extensionUri);
}

async function handleExportFromManager(
  items: Array<{ provider: AgentSession["provider"]; id: string }> | undefined,
  refreshTree: () => Promise<void>
): Promise<void> {
  const catalog = loadCatalogSettings();
  const folder = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: t("dialog.exportSelectFolderOpenLabel")
  });
  if (!folder?.[0]) {
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outputDir = path.join(folder[0].fsPath, `agent-resume-catalog-${stamp}`);

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: t("progress.exportingSessions"),
      cancellable: false
    },
    async () => {
      await refreshTree();
      const result = await exportCatalogWithTranscripts({
        dbPath: catalog.dbPath,
        outputDir,
        onlySessions: items?.length ? items : undefined
      });
      vscode.window.showInformationMessage(
        t(
          "notification.sessionManagerExported",
          result.sessionCount,
          result.transcriptFileCount,
          result.outputDir
        )
      );
    }
  );
}

/** Resolves many (provider, id) items in a single batched lookup instead of one query each. */
async function resolveManagerItems(
  dbPath: string,
  items: Array<{ provider: AgentSession["provider"]; id: string }>
): Promise<AgentSession[]> {
  const found = await querySessionsByKeys(dbPath, items, undefined, { includeArchived: true });
  const byKey = new Map(found.map((session) => [`${session.provider}:${session.id}`, session]));
  const ordered: AgentSession[] = [];
  for (const item of items) {
    const session = byKey.get(`${item.provider}:${item.id}`);
    if (session) {
      ordered.push(session);
    }
  }
  return ordered;
}

async function handleArchiveFromManager(
  items: Array<{ provider: AgentSession["provider"]; id: string }>,
  refreshTree: () => Promise<void>
): Promise<void> {
  const catalog = loadCatalogSettings();
  const sessions = await resolveManagerItems(catalog.dbPath, items);

  if (!sessions.length) {
    return;
  }

  const archiveButton = t("dialog.buttonArchive");
  const confirm = await vscode.window.showWarningMessage(
    t("dialog.archiveMultipleConfirm", sessions.length),
    { modal: true },
    archiveButton
  );
  if (confirm !== archiveButton) {
    return;
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: t("progress.archivingSessions"),
      cancellable: false
    },
    async () => {
      await archiveSessionsInCatalog(catalog.dbPath, sessions);
    }
  );

  // refreshTree already runs a full syncCatalog; an extra one here doubled the work.
  await refreshTree();
  vscode.window.showInformationMessage(t("notification.sessionManagerArchived", sessions.length));
  managerPanel?.webview.postMessage({ type: "archiveDone" });
}

async function handleUnarchiveFromManager(
  items: Array<{ provider: AgentSession["provider"]; id: string }>,
  refreshTree: () => Promise<void>
): Promise<void> {
  const catalog = loadCatalogSettings();
  const sessions = await resolveManagerItems(catalog.dbPath, items);

  if (!sessions.length) {
    return;
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: t("progress.unarchivingSessions"),
      cancellable: false
    },
    async () => {
      await unarchiveSessionsInCatalog(catalog.dbPath, sessions);
    }
  );

  await refreshTree();
  vscode.window.showInformationMessage(t("notification.sessionManagerUnarchived", sessions.length));
  managerPanel?.webview.postMessage({ type: "archiveDone" });
}

async function postManagerInit(
  webview: vscode.Webview,
  tree: SessionTreeProvider,
  buildLoadOptions: () => HistoryLoadOptions,
  extensionUri?: vscode.Uri,
  archiveScope: CatalogArchiveScope = activeManagerArchiveScope
): Promise<void> {
  try {
    const catalog = loadCatalogSettings();
    // No syncCatalog here: every reveal/scope-switch/archive used to force a full history
    // rescan. The catalog is synced by refreshTree (explicit "resync" message) and by the
    // archive/unarchive flows themselves; init just queries the existing DB.
    const outputLanguage = getLlmOutputLanguage();
    const [stats, gtdCounts, firstPage] = await Promise.all([
      queryManagerStats(catalog.dbPath, archiveScope),
      queryGtdCountsFromCatalog(catalog.dbPath, undefined, archiveScope),
      queryFilteredSessionsPage(catalog.dbPath, {
        limit: activeManagerPageSize,
        offset: 0,
        archiveScope,
        outputLanguage,
        summaryPolicy: "any"
      })
    ]);
    const taggedCount = GTD_STATUSES.reduce((sum, status) => sum + (gtdCounts[status] ?? 0), 0);
    const sessions = serializeManagerSessions(firstPage.sessions, tree);
    webview.postMessage({
      type: "init",
      archiveScope,
      pageSize: activeManagerPageSize,
      page: 1,
      uiStrings: getSessionManagerUiStrings(),
      ...(extensionUri ? { providerIcons: buildWebviewAgentIconMap(webview, extensionUri) } : {}),
      sessions,
      stats,
      untaggedCount: Math.max(0, stats.total - taggedCount),
      filteredTotal: firstPage.total,
      hasMore: sessions.length < firstPage.total,
      gtdStatuses: GTD_STATUSES.map((status) => ({
        status,
        label: gtdStatusLabel(status),
        count: gtdCounts[status] ?? 0
      }))
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(t("notification.sessionManagerLoadFailed", message));
  }
}

async function handleManagerQueryPage(
  webview: vscode.Webview,
  tree: SessionTreeProvider,
  message: {
    offset?: number;
    limit?: number;
    search?: string;
    providers?: string[];
    ageDays?: string;
    gtdFilter?: string | null;
    archiveScope?: string;
  }
): Promise<void> {
  const catalog = loadCatalogSettings();
  const limit = Math.max(1, Math.min(Math.floor(message.limit ?? activeManagerPageSize), 500));
  activeManagerPageSize = limit;
  let offset = Math.max(0, Math.floor(message.offset ?? 0));
  const days = message.ageDays && message.ageDays !== "all" ? Number(message.ageDays) : 0;
  const olderThanMs = days > 0 ? Date.now() - days * 24 * 60 * 60 * 1000 : undefined;
  const archiveScope = message.archiveScope ? normalizeArchiveScope(message.archiveScope) : activeManagerArchiveScope;
  activeManagerArchiveScope = archiveScope;
  const providers = Array.isArray(message.providers) ? message.providers : undefined;
  if (providers && providers.length === 0) {
    webview.postMessage({
      type: "pageResult",
      offset: 0,
      page: 1,
      pageSize: limit,
      append: false,
      total: 0,
      hasMore: false,
      sessions: []
    });
    return;
  }
  const queryOptions = {
    limit,
    offset,
    search: message.search,
    providers,
    olderThanMs,
    gtdFilter: message.gtdFilter,
    archiveScope,
    outputLanguage: getLlmOutputLanguage(),
    summaryPolicy: "any" as const
  };
  let page = await queryFilteredSessionsPage(catalog.dbPath, queryOptions);
  if (page.total > 0 && offset >= page.total) {
    const lastPage = Math.max(1, Math.ceil(page.total / limit));
    offset = (lastPage - 1) * limit;
    page = await queryFilteredSessionsPage(catalog.dbPath, { ...queryOptions, offset });
  }
  const sessions = serializeManagerSessions(page.sessions, tree);
  webview.postMessage({
    type: "pageResult",
    offset,
    page: Math.floor(offset / limit) + 1,
    pageSize: limit,
    append: false,
    total: page.total,
    hasMore: offset + sessions.length < page.total,
    sessions
  });
}

function serializeManagerSessions(
  sessions: AgentSession[],
  tree: SessionTreeProvider
): ManagerSessionPayload[] {
  const enrichedSessions = enrichSessionsWithTreeSummaries(sessions, tree.getSessions());
  return enrichedSessions.map((enrichedSession) => {
    const subtitle = buildSessionSubtitle(enrichedSession);
    const search = enrichSearchSessionItem(enrichedSession, tree);
    return {
      provider: enrichedSession.provider,
      id: enrichedSession.id,
      title: search.title,
      projectPath: enrichedSession.projectPath,
      projectName: search.projectName,
      updatedAtMs: enrichedSession.updatedAt,
      updatedAtLabel: relativeTime(enrichedSession.updatedAt),
      subtitle,
      ...(search.gtdStatus && search.gtdStatusLabel
        ? { gtdStatus: search.gtdStatus, gtdStatusLabel: search.gtdStatusLabel }
        : {}),
      ...(enrichedSession.panelArchived ? { archived: true } : {})
    };
  });
}

function normalizeArchiveScope(value: unknown): CatalogArchiveScope {
  if (value === "archived" || value === "all") {
    return value;
  }
  return "active";
}

function getWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const htmlPath = vscode.Uri.joinPath(extensionUri, "media", "sessionManager.html").fsPath;
  const styleUri = webview
    .asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "sessionManager.css"))
    .with({ query: WEBVIEW_ASSET_VERSION });
  const scriptUri = webview
    .asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "sessionManager.js"))
    .with({ query: WEBVIEW_ASSET_VERSION });
  const nonce = getNonce();

  let html = fs.readFileSync(htmlPath, "utf8");
  html = html
    .replaceAll("{{cspSource}}", webview.cspSource)
    .replaceAll("{{nonce}}", nonce)
    .replaceAll("{{styleUri}}", styleUri.toString())
    .replaceAll("{{scriptUri}}", scriptUri.toString());

  return html;
}

export async function refreshSessionManagerPanel(): Promise<void> {
  if (!managerPanel || !activeManagerTree || !activeManagerBuildLoadOptions) {
    return;
  }

  managerPanel.title = t("panel.sessionManagerTitle");
  await postManagerInit(
    managerPanel.webview,
    activeManagerTree,
    activeManagerBuildLoadOptions,
    activeManagerExtensionUri
  );
}

function getNonce(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let text = "";
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}