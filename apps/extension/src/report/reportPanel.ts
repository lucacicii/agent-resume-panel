import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  calendarCells,
  dayKeyFromDate,
  digestIndex,
  isFuturePeriod,
  legacyDesktopDbPath,
  listReportEntriesInRange,
  listReportEntryIdsInRange,
  listSessionDayKeysInRange,
  listSessionsInRange,
  paddedMonthRange,
  rangeForPeriod,
  reportLevelForPeriod,
  viewMonthKey,
  type ReportEntry,
  type ReportPeriodType
} from "@agent-resume/core/extension";
import { AcpChatManager } from "../acp/acpChatManager";
import { panelHomeFromConfig } from "../acp/config";
import { loadCatalogSettings } from "../catalog";
import { querySessionById } from "../catalog/query";
import { AgentSession } from "../history/types";
import { t } from "../i18n";
import { isLlmConfigured } from "../llm/config";
import { openSessionPreviewPanel } from "../preview/sessionPreviewPanel";
import { openSettingsPanelToLlm } from "../settings/settingsPanel";
import { loadPanelSettingsFile, upsertPanelReportFormat } from "../settings/panelSettingsFile";
import { SessionTreeProvider } from "../tree/sessionTree";
import { relativeTime } from "../util/relativeTime";
import { getReportViewerUiStrings } from "../webview/uiStrings";
import {
  normalizeReportFormatConfig,
  REPORT_FORMAT_TEMPLATES,
  type ReportFormatConfig
} from "./reportFormat";
import { generatePeriodReport } from "./reportGenerator";

type Focus = { type: ReportPeriodType; key: string };

interface ReportSessionPayload {
  provider: AgentSession["provider"];
  id: string;
  title: string;
  projectPath: string;
  projectName: string;
  updatedAtMs: number;
  updatedAtLabel: string;
  archived: boolean;
}

interface MonthPayload {
  year: number;
  month: number;
  monthKey: string;
  cells: ReturnType<typeof calendarCells>;
  digestKeys: string[];
  sessionDays: string[];
  hasMonthDigest: boolean;
}

let reportPanel: vscode.WebviewPanel | undefined;
let activeTree: SessionTreeProvider | undefined;
let activeRefreshTree: (() => Promise<void>) | undefined;
let activeContext: vscode.ExtensionContext | undefined;
let activeAcpChatManager: AcpChatManager | undefined;
let isGenerating = false;

let viewState = {
  year: new Date().getFullYear(),
  month: new Date().getMonth()
};
let focusState: Focus = { type: "day", key: dayKeyFromDate(new Date()) };

function localResourceRoots(extensionUri: vscode.Uri): vscode.Uri[] {
  return [
    vscode.Uri.joinPath(extensionUri, "media"),
    vscode.Uri.joinPath(extensionUri, "node_modules", "marked"),
    vscode.Uri.joinPath(extensionUri, "node_modules", "dompurify")
  ];
}

export async function openReportPanel(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  refreshTree: () => Promise<void>,
  acpChatManager: AcpChatManager
): Promise<void> {
  const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;
  activeTree = tree;
  activeRefreshTree = refreshTree;
  activeContext = context;
  activeAcpChatManager = acpChatManager;

  if (reportPanel) {
    reportPanel.title = t("panel.reportTitle");
    reportPanel.reveal(column);
    await postInit(reportPanel.webview);
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    "agentResume.reportViewer",
    t("panel.reportTitle"),
    column,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: localResourceRoots(context.extensionUri)
    }
  );
  attachReportPanel(panel, context, tree, refreshTree, acpChatManager);
}

export async function restoreReportPanel(
  panel: vscode.WebviewPanel,
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  refreshTree: () => Promise<void>,
  acpChatManager: AcpChatManager
): Promise<void> {
  if (reportPanel && reportPanel !== panel) {
    reportPanel.dispose();
  }
  panel.title = t("panel.reportTitle");
  panel.webview.options = {
    enableScripts: true,
    localResourceRoots: localResourceRoots(context.extensionUri)
  };
  attachReportPanel(panel, context, tree, refreshTree, acpChatManager);
}

export async function refreshReportPanel(): Promise<void> {
  if (!reportPanel) {
    return;
  }
  reportPanel.title = t("panel.reportTitle");
  await postInit(reportPanel.webview);
}

function attachReportPanel(
  panel: vscode.WebviewPanel,
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  refreshTree: () => Promise<void>,
  acpChatManager: AcpChatManager
): void {
  reportPanel = panel;
  activeTree = tree;
  activeRefreshTree = refreshTree;
  activeContext = context;
  activeAcpChatManager = acpChatManager;

  panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "resources", "agent-resume.svg");
  panel.webview.html = getWebviewHtml(panel.webview, context.extensionUri);

  panel.webview.onDidReceiveMessage(
    async (message: {
      type?: string;
      year?: number;
      month?: number;
      focusType?: ReportPeriodType;
      focusKey?: string;
      provider?: AgentSession["provider"];
      id?: string;
      text?: string;
      preset?: string;
      customFormat?: string;
      regenerate?: boolean;
    }) => {
      if (!reportPanel) {
        return;
      }

      if (message.type === "ready" || message.type === "refresh") {
        await postInit(reportPanel.webview);
        return;
      }

      if (message.type === "setView" && Number.isFinite(message.year) && Number.isFinite(message.month)) {
        viewState = { year: Number(message.year), month: Number(message.month) };
        const monthKey = viewMonthKey(viewState.year, viewState.month);
        if (focusState.type === "month") {
          focusState = { type: "month", key: monthKey };
        }
        await postMonthAndFocus(reportPanel.webview);
        return;
      }

      if (
        message.type === "selectFocus" &&
        (message.focusType === "day" || message.focusType === "week" || message.focusType === "month") &&
        typeof message.focusKey === "string" &&
        message.focusKey.trim()
      ) {
        focusState = { type: message.focusType, key: message.focusKey.trim() };
        await postFocus(reportPanel.webview);
        return;
      }

      if (message.type === "openSession" && message.provider && message.id) {
        await handleOpenSession(message.provider, message.id);
        return;
      }

      if (message.type === "generateReport") {
        await handleGenerateReport(reportPanel.webview);
        return;
      }

      if (message.type === "copyText" && typeof message.text === "string") {
        await vscode.env.clipboard.writeText(message.text);
        return;
      }

      if (message.type === "openSettings" && activeContext) {
        await openSettingsPanelToLlm(activeContext);
        return;
      }

      if (message.type === "saveReportFormat") {
        const normalized = normalizeReportFormatConfig({
          preset: message.preset as ReportFormatConfig["preset"],
          customFormat: message.customFormat
        });
        await upsertPanelReportFormat(normalized);
        void reportPanel.webview.postMessage({
          type: "reportFormatUpdated",
          reportFormat: normalized
        });
        if (message.regenerate) {
          await handleGenerateReport(reportPanel.webview);
        }
        return;
      }
    }
  );

  panel.onDidDispose(() => {
    if (reportPanel === panel) {
      reportPanel = undefined;
    }
  });
}

async function handleOpenSession(provider: AgentSession["provider"], id: string): Promise<void> {
  if (!activeTree || !activeRefreshTree || !activeContext || !activeAcpChatManager) {
    return;
  }
  const session = await querySessionById(loadCatalogSettings().dbPath, provider, id, {
    includeArchived: true
  });
  if (!session) {
    vscode.window.showWarningMessage(t("notification.previewFailed", `${provider}:${id}`));
    return;
  }
  await openSessionPreviewPanel(session, activeTree, activeRefreshTree, activeContext, activeAcpChatManager);
}

async function handleGenerateReport(webview: vscode.Webview): Promise<void> {
  if (isGenerating || !activeContext) {
    return;
  }
  const configured = await isLlmConfigured(activeContext);
  if (!configured) {
    const action = await vscode.window.showWarningMessage(
      t("error.llmNotConfigured"),
      t("dialog.buttonOpenSettings")
    );
    if (action === t("dialog.buttonOpenSettings")) {
      await openSettingsPanelToLlm(activeContext);
    }
    return;
  }

  const focus: Focus = focusState;
  const range = rangeForPeriod(focus.type, focus.key);
  if (!range) {
    return;
  }

  isGenerating = true;
  void webview.postMessage({ type: "generating", active: true });
  try {
    const catalogDb = loadCatalogSettings().dbPath;
    const panelHome = panelHomeFromConfig();
    const sessions = await listSessionsInRange(catalogDb, range.fromMs, range.toMs);
    await generatePeriodReport({
      context: activeContext,
      catalogDbPath: catalogDb,
      panelHome,
      focusType: focus.type,
      focusKey: focus.key,
      sessions
    });
    await postMonthAndFocus(webview);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    void webview.postMessage({ type: "error", message: msg });
    vscode.window.showErrorMessage(msg);
  } finally {
    isGenerating = false;
    void webview.postMessage({ type: "generating", active: false });
  }
}

async function readReportFormat(): Promise<ReportFormatConfig> {
  try {
    const settings = await loadPanelSettingsFile(panelHomeFromConfig());
    return normalizeReportFormatConfig(settings.report);
  } catch {
    return normalizeReportFormatConfig();
  }
}

async function postInit(webview: vscode.Webview): Promise<void> {
  const [llmConfigured, reportFormat] = await Promise.all([
    activeContext ? isLlmConfigured(activeContext) : Promise.resolve(false),
    readReportFormat()
  ]);
  void webview.postMessage({
    type: "init",
    uiStrings: getReportViewerUiStrings(),
    todayKey: dayKeyFromDate(new Date()),
    llmConfigured,
    generating: isGenerating,
    reportFormat,
    formatTemplates: REPORT_FORMAT_TEMPLATES
  });
  await postMonthAndFocus(webview);
}

async function postMonthAndFocus(webview: vscode.Webview): Promise<void> {
  const catalogDb = loadCatalogSettings().dbPath;
  const legacyDb = legacyDesktopDbPath(panelHomeFromConfig());
  const padded = paddedMonthRange(viewState.year, viewState.month);

  const monthKey = viewMonthKey(viewState.year, viewState.month);
  const [digestKeys, sessionDays] = await Promise.all([
    listReportEntryIdsInRange(catalogDb, padded.fromMs, padded.toMs, { legacyDesktopDbPath: legacyDb }),
    listSessionDayKeysInRange(catalogDb, padded.fromMs, padded.toMs)
  ]);

  const monthPayload: MonthPayload = {
    year: viewState.year,
    month: viewState.month,
    monthKey,
    cells: calendarCells(viewState.year, viewState.month),
    digestKeys,
    sessionDays,
    hasMonthDigest: digestKeys.includes(`monthly:${monthKey}`)
  };

  void webview.postMessage({
    type: "monthData",
    month: monthPayload,
    focus: focusState
  });
  await postFocus(webview);
}

async function postFocus(webview: vscode.Webview): Promise<void> {
  const catalogDb = loadCatalogSettings().dbPath;
  const legacyDb = legacyDesktopDbPath(panelHomeFromConfig());
  const range = rangeForPeriod(focusState.type, focusState.key);
  if (!range) {
    return;
  }

  const level = reportLevelForPeriod(focusState.type);
  const [entries, sessions] = await Promise.all([
    listReportEntriesInRange(catalogDb, range.fromMs, range.toMs, {
      level,
      legacyDesktopDbPath: legacyDb
    }),
    listSessionsInRange(catalogDb, range.fromMs, range.toMs, 500)
  ]);

  const idx = digestIndex(entries);
  const entry: ReportEntry | null = idx.get(`${level}:${focusState.key}`) ?? null;

  const sessionPayloads: ReportSessionPayload[] = sessions.map((s) => ({
    provider: s.provider,
    id: s.id,
    title: s.title,
    projectPath: s.projectPath,
    projectName: s.projectPath ? path.basename(s.projectPath) || s.projectPath : "Workspace",
    updatedAtMs: s.updatedAt,
    updatedAtLabel: relativeTime(s.updatedAt),
    archived: Boolean(s.archived || s.panelArchived)
  }));

  void webview.postMessage({
    type: "focusData",
    focus: focusState,
    isFuture: isFuturePeriod(focusState.type, focusState.key),
    entry,
    entryUpdatedAtLabel: entry ? relativeTime(entry.createdAtMs) : null,
    sessions: sessionPayloads
  });
}

function getWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const htmlPath = path.join(extensionUri.fsPath, "media", "reportViewer.html");
  const nonce = crypto.randomBytes(16).toString("base64");
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "reportViewer.css"));
  const markdownStyleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "previewMarkdown.css"));
  const markedUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "node_modules", "marked", "lib", "marked.umd.js")
  );
  const purifyUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "node_modules", "dompurify", "dist", "purify.min.js")
  );
  const markdownScriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "previewMarkdown.js"));
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "reportViewer.js"));

  return fs
    .readFileSync(htmlPath, "utf8")
    .replaceAll("{{cspSource}}", webview.cspSource)
    .replaceAll("{{nonce}}", nonce)
    .replaceAll("{{styleUri}}", styleUri.toString())
    .replaceAll("{{markdownStyleUri}}", markdownStyleUri.toString())
    .replaceAll("{{markedUri}}", markedUri.toString())
    .replaceAll("{{purifyUri}}", purifyUri.toString())
    .replaceAll("{{markdownScriptUri}}", markdownScriptUri.toString())
    .replaceAll("{{scriptUri}}", scriptUri.toString());
}
