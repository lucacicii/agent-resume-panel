import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { llmOverridesFromDraft } from "../llm/config";
import { listLlmModels, testLlmConnection } from "../llm/sessionAssist";
import { t } from "../i18n";
import { getSettingsUiStrings } from "../webview/uiStrings";
import {
  isUnregisteredConfigurationError,
  promptReloadIfContributionsStale,
  promptReloadWindow
} from "../upgrade/contributionSync";
import { PANEL_DOC_ISSUES, PANEL_DOC_MCP, PANEL_DOC_README } from "../constants/docLinks";
import { getExtensionRoot } from "../util/extensionRoot";
import {
  copyAgentInstallPrompt,
  getMcpStatusSummary,
  getMcpToolsCatalog,
  openMcpDocumentation,
  verifyMcpRegistration
} from "../mcp/configureMcpCommand";
import { getRecallHookStatusSummary } from "../hooks/configureRecallHookCommand";
import { applySettingsPatch, loadSettingsSnapshot } from "./settingsIO";
import { runPluginSelfCheck } from "../plugins/pluginHealth";

let settingsPanel: vscode.WebviewPanel | undefined;
let activeContext: vscode.ExtensionContext | undefined;
let pendingActiveSection: string | undefined;

interface WebviewMessage {
  type?: string;
  patch?: Record<string, unknown>;
  draft?: Record<string, unknown>;
  silent?: boolean;
  href?: string;
  text?: string;
}

export async function openSettingsPanel(context: vscode.ExtensionContext): Promise<void> {
  await revealSettingsPanel(context);
}

export async function openSettingsPanelToProjectMenu(context: vscode.ExtensionContext): Promise<void> {
  pendingActiveSection = "projectMenu";
  await revealSettingsPanel(context);
}

export async function openSettingsPanelToSessionMenu(context: vscode.ExtensionContext): Promise<void> {
  pendingActiveSection = "sessionMenu";
  await revealSettingsPanel(context);
}

export async function openSettingsPanelToAcp(context: vscode.ExtensionContext): Promise<void> {
  pendingActiveSection = "acp";
  await revealSettingsPanel(context);
}

export async function openSettingsPanelToLlm(context: vscode.ExtensionContext): Promise<void> {
  pendingActiveSection = "llm";
  await revealSettingsPanel(context);
}

export async function openSettingsPanelToMcp(context: vscode.ExtensionContext): Promise<void> {
  pendingActiveSection = "mcp";
  await revealSettingsPanel(context);
}

export async function openSettingsPanelToPlugins(context: vscode.ExtensionContext): Promise<void> {
  pendingActiveSection = "plugins";
  await revealSettingsPanel(context);
}

async function revealSettingsPanel(context: vscode.ExtensionContext): Promise<void> {
  await promptReloadIfContributionsStale(context);
  const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;

  if (settingsPanel) {
    activeContext = context;
    settingsPanel.reveal(column);
    await sendInit(settingsPanel.webview, context);
    return;
  }

  const panel = vscode.window.createWebviewPanel(
    "agentResume.settings",
    t("panel.settingsTitle"),
    column,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(getExtensionUri(), "media")]
    }
  );

  await attachSettingsPanel(panel, context);
}

export async function restoreSettingsPanel(
  panel: vscode.WebviewPanel,
  context: vscode.ExtensionContext
): Promise<void> {
  if (settingsPanel) {
    panel.dispose();
    return;
  }

  panel.title = t("panel.settingsTitle");
  panel.webview.options = {
    enableScripts: true,
    localResourceRoots: [vscode.Uri.joinPath(getExtensionUri(), "media")]
  };
  await attachSettingsPanel(panel, context);
}

async function attachSettingsPanel(
  panel: vscode.WebviewPanel,
  context: vscode.ExtensionContext
): Promise<void> {
  settingsPanel = panel;
  activeContext = context;
  settingsPanel.iconPath = vscode.Uri.joinPath(getExtensionUri(), "resources", "agent-resume.svg");
  settingsPanel.webview.html = getWebviewHtml(settingsPanel.webview);

  settingsPanel.webview.onDidReceiveMessage(async (message: WebviewMessage) => {
    const ctx = activeContext;
    if (!ctx) {
      return;
    }

    if (message.type === "ready") {
      await sendInit(settingsPanel!.webview, ctx);
      return;
    }

    if (message.type === "save" && message.patch) {
      try {
        await applySettingsPatch(ctx, message.patch);
        await sendInit(settingsPanel!.webview, ctx);
        settingsPanel!.webview.postMessage({ type: "saved" });
      } catch (error) {
        if (isUnregisteredConfigurationError(error)) {
          void promptReloadWindow(t("error.settingsConfigurationRequiresReload"));
        }
        settingsPanel!.webview.postMessage({
          type: "saveError",
          error: isUnregisteredConfigurationError(error)
            ? t("error.settingsConfigurationRequiresReload")
            : formatError(error)
        });
      }
      return;
    }

    if (message.type === "openExternal" && message.href) {
      await vscode.env.openExternal(vscode.Uri.parse(message.href));
      return;
    }

    if (message.type === "openSupport") {
      await vscode.commands.executeCommand("agentResume.support");
      return;
    }

    if (message.type === "openVscodeSettings") {
      await vscode.commands.executeCommand("workbench.action.openSettings", `@ext:${ctx.extension.id}`);
      return;
    }

    if (message.type === "configureMcp") {
      await vscode.commands.executeCommand("agentResume.configureMcp");
      if (settingsPanel) {
        await sendInit(settingsPanel.webview, ctx);
      }
      return;
    }

    if (message.type === "configureRecallHook") {
      await vscode.commands.executeCommand("agentResume.configureRecallHook");
      if (settingsPanel) {
        await sendInit(settingsPanel.webview, ctx);
      }
      return;
    }

    if (message.type === "copyMcpPrompt") {
      await copyAgentInstallPrompt(ctx);
      if (settingsPanel) {
        await sendInit(settingsPanel.webview, ctx);
      }
      return;
    }

    if (message.type === "verifyMcp") {
      const result = await verifyMcpRegistration(ctx);
      if (settingsPanel) {
        settingsPanel.webview.postMessage({ type: "mcpVerifyResult", result });
      }
      return;
    }

    if (message.type === "openMcpDocs") {
      await openMcpDocumentation();
      return;
    }

    if (message.type === "runPluginHealth") {
      try {
        const overview = await runPluginSelfCheck();
        settingsPanel?.webview.postMessage({ type: "pluginHealthResult", overview });
      } catch (error) {
        settingsPanel?.webview.postMessage({ type: "pluginHealthResult", error: formatError(error) });
      }
      return;
    }

    if (message.type === "copyText" && typeof message.text === "string" && message.text) {
      await vscode.env.clipboard.writeText(message.text);
      return;
    }

    if (message.type === "testLlm") {
      try {
        const messageText = await testLlmConnection(ctx, llmOverridesFromDraft(message.draft));
        settingsPanel!.webview.postMessage({ type: "testResult", success: true, message: messageText });
      } catch (error) {
        settingsPanel!.webview.postMessage({
          type: "testResult",
          success: false,
          message: formatError(error)
        });
      }
      return;
    }

    if (message.type === "fetchLlmModels") {
      try {
        const models = await listLlmModels(ctx, llmOverridesFromDraft(message.draft));
        settingsPanel!.webview.postMessage({
          type: "llmModelsResult",
          success: true,
          models,
          silent: Boolean(message.silent)
        });
      } catch (error) {
        settingsPanel!.webview.postMessage({
          type: "llmModelsResult",
          success: false,
          error: formatError(error),
          silent: Boolean(message.silent)
        });
      }
      return;
    }
  });

  settingsPanel.onDidDispose(() => {
    settingsPanel = undefined;
    activeContext = undefined;
    pendingActiveSection = undefined;
  });

  await sendInit(settingsPanel.webview, context);
}

async function sendInit(webview: vscode.Webview, context: vscode.ExtensionContext): Promise<void> {
  const snapshot = await loadSettingsSnapshot(context);
  const activeSection = pendingActiveSection;
  pendingActiveSection = undefined;

  webview.postMessage({
    type: "init",
    sections: snapshot.sections,
    values: snapshot.values,
    llmApiKeyConfigured: snapshot.llmApiKeyConfigured,
    projectMenu: snapshot.projectMenu,
    sessionMenu: snapshot.sessionMenu,
    mcpStatus: getMcpStatusSummary(),
    mcpTools: getMcpToolsCatalog(),
    recallHookStatus: getRecallHookStatusSummary(),
    activeSection,
    uiStrings: getSettingsUiStrings(),
    docLinks: {
      documentation: PANEL_DOC_README,
      mcpDocumentation: PANEL_DOC_MCP,
      reportIssue: PANEL_DOC_ISSUES
    }
  });
}

export async function refreshSettingsPanel(): Promise<void> {
  if (!settingsPanel || !activeContext) {
    return;
  }
  settingsPanel.title = t("panel.settingsTitle");
  await sendInit(settingsPanel.webview, activeContext);
}

function getWebviewHtml(webview: vscode.Webview): string {
  const extensionUri = getExtensionUri();
  const cacheBust = Date.now();
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "settings.css"));
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "settings.js"));
  const nonce = getNonce();

  let html = readMediaFile(path.join(extensionUri.fsPath, "media", "settings.html"));
  html = html
    .replaceAll("{{cspSource}}", webview.cspSource)
    .replaceAll("{{nonce}}", nonce)
    .replaceAll("{{styleUri}}", `${styleUri.toString()}?v=${cacheBust}`)
    .replaceAll("{{scriptUri}}", `${scriptUri.toString()}?v=${cacheBust}`);

  return html;
}

function getExtensionUri(): vscode.Uri {
  return vscode.Uri.file(getExtensionRoot());
}

function readMediaFile(filePath: string): string {
  return fs.readFileSync(filePath, "utf8");
}

function getNonce(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let text = "";
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}