import * as path from "node:path";
import * as vscode from "vscode";
import { AgentSession } from "../history";
import { t } from "../i18n";
import { storePendingResume } from "./pendingResume";

/**
 * Bump this when OpenAI changes Codex IDE resume routing.
 * Setting `agentResume.codexIdePanelResume.implementationVersion` must match for panel resume to run.
 */
const CODEX_IDE_PANEL_IMPLEMENTATION_VERSION = 1;

const CODEX_IDE_PANEL_IMPLEMENTATION_NOTE =
  "v2: {editorScheme}://openai.chatgpt/local/{id} only; codex:// deep links belong to the desktop app (resume mode \"app\")";

const CODEX_EXTENSION_IDS = ["openai.chatgpt", "OpenAI.chatgpt"];
const CODEX_OPEN_SIDEBAR_COMMAND = "chatgpt.openSidebar";
const CODEX_LOCAL_ROUTE_PREFIX = "/local";

const WARNING_STATE_KEY = "agentResume.codexIdePanelWarningShown";

type CodexResumeMode = "terminal" | "panel" | "app";

type CodexIdePanelResumeResult = "opened" | "needsFolderOpen" | "disabled" | "unsupported";

export function getCodexResumeMode(): CodexResumeMode {
  return vscode.workspace
    .getConfiguration("agentResume")
    .get<CodexResumeMode>("codexResumeMode", "terminal");
}

function isCodexIdePanelResumeEnabled(): boolean {
  return vscode.workspace
    .getConfiguration("agentResume")
    .get<boolean>("codexIdePanelResume.enabled", true);
}

function isCodexIdePanelImplementationCompatible(): boolean {
  const expected = vscode.workspace
    .getConfiguration("agentResume")
    .get<number>(
      "codexIdePanelResume.implementationVersion",
      CODEX_IDE_PANEL_IMPLEMENTATION_VERSION
    );

  return expected === CODEX_IDE_PANEL_IMPLEMENTATION_VERSION;
}

export function shouldResumeCodexInIdePanel(): boolean {
  return (
    getCodexResumeMode() === "panel" &&
    isCodexIdePanelResumeEnabled() &&
    isCodexIdePanelImplementationCompatible()
  );
}

export function isCodexIdePanelResumeAvailable(): boolean {
  return isCodexIdePanelResumeEnabled() && isCodexIdePanelImplementationCompatible();
}

function getCodexExtension(): vscode.Extension<unknown> | undefined {
  for (const extensionId of CODEX_EXTENSION_IDS) {
    const extension = vscode.extensions.getExtension(extensionId);
    if (extension) {
      return extension;
    }
  }

  return vscode.extensions.all.find((extension) => extension.id.toLowerCase().endsWith(".chatgpt"));
}

export async function applyCodexIdePanelContext(): Promise<void> {
  await vscode.commands.executeCommand(
    "setContext",
    "agentResume.codexIdePanelResume.enabled",
    isCodexIdePanelResumeAvailable()
  );
}

async function openCodexIdePanelResume(
  session: AgentSession,
  context?: vscode.ExtensionContext
): Promise<CodexIdePanelResumeResult> {
  if (session.provider !== "codex") {
    return "unsupported";
  }

  if (!isCodexIdePanelResumeEnabled()) {
    vscode.window.showWarningMessage(t("warning.codexIdePanelDisabled"));
    return "disabled";
  }

  if (!isCodexIdePanelImplementationCompatible()) {
    const expected = vscode.workspace
      .getConfiguration("agentResume")
      .get<number>("codexIdePanelResume.implementationVersion", CODEX_IDE_PANEL_IMPLEMENTATION_VERSION);

    vscode.window.showWarningMessage(
      t(
        "warning.codexIdePanelVersionMismatch",
        CODEX_IDE_PANEL_IMPLEMENTATION_VERSION,
        expected
      )
    );
    return "disabled";
  }

  await showExperimentalWarning(context);

  const extension = getCodexExtension();
  if (!extension) {
    const install = t("dialog.buttonInstallExtension");
    const choice = await vscode.window.showWarningMessage(
      t("warning.codexExtensionNotInstalled"),
      install
    );
    if (choice === install) {
      await vscode.commands.executeCommand("workbench.extensions.search", CODEX_EXTENSION_IDS[0]);
    }
    return "unsupported";
  }

  if (!isSessionWorkspaceOpen(session.projectPath)) {
    return "needsFolderOpen";
  }

  try {
    if (!extension.isActive) {
      await extension.activate();
    }

    const opened = await invokeCodexIdePanelOpen(session.id, extension.id);
    if (opened) {
      return "opened";
    }

    vscode.window.showErrorMessage(t("error.failedOpenCodexIdePanelManual"));
    return "unsupported";
  } catch (error) {
    vscode.window.showErrorMessage(t("error.failedOpenCodexIdePanel", formatError(error)));
    return "unsupported";
  }
}

export async function openCodexIdePanelResumeFlow(
  session: AgentSession,
  context?: vscode.ExtensionContext
): Promise<void> {
  const result = await openCodexIdePanelResume(session, context);
  if (result === "opened" || result === "disabled" || result === "unsupported") {
    return;
  }

  if (!context) {
    vscode.window.showWarningMessage(t("warning.openProjectFirstOrOpenFolderResume"));
    return;
  }

  await storePendingResume(context, session, { codexPanel: true });
  await vscode.commands.executeCommand(
    "vscode.openFolder",
    vscode.Uri.file(normalizePath(session.projectPath)),
    true
  );
}

async function invokeCodexIdePanelOpen(sessionId: string, extensionId: string): Promise<boolean> {
  try {
    await vscode.commands.executeCommand(CODEX_OPEN_SIDEBAR_COMMAND);
  } catch {
    // Sidebar may already be visible; continue with route open attempts.
  }

  // Panel resume must stay inside the editor. The editor-scheme URI reaches the
  // Codex extension's UriHandler (`vscode.open` → handleUri → webview route
  // /local/{id}, which attaches and resumes the thread). `codex://threads/{id}`
  // and `openai-codex://route/local/{id}` are resolved by the OS instead: with no
  // Codex desktop app installed, macOS reports "no application set to open the URL".
  const handlerUri = buildCodexExtensionHandlerUri(sessionId, extensionId);
  return tryOpenUri(handlerUri);
}

function buildCodexExtensionHandlerUri(sessionId: string, extensionId: string): vscode.Uri {
  const scheme = vscode.env.uriScheme || "vscode";
  return vscode.Uri.parse(
    `${scheme}://${extensionId}${CODEX_LOCAL_ROUTE_PREFIX}/${encodeURIComponent(sessionId)}`
  );
}

async function tryOpenUri(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.commands.executeCommand("vscode.open", uri);
    return true;
  } catch {
    return false;
  }
}

async function showExperimentalWarning(context?: vscode.ExtensionContext): Promise<void> {
  if (!context?.globalState.get<boolean>(WARNING_STATE_KEY)) {
    await context?.globalState.update(WARNING_STATE_KEY, true);
    vscode.window.showWarningMessage(
      t("warning.codexIdePanelExperimental", CODEX_IDE_PANEL_IMPLEMENTATION_NOTE)
    );
  }
}

function isSessionWorkspaceOpen(projectPath: string): boolean {
  const target = normalizePath(projectPath);
  return (
    vscode.workspace.workspaceFolders?.some((folder) => normalizePath(folder.uri.fsPath) === target) ?? false
  );
}

function normalizePath(input: string): string {
  return path.resolve(input);
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
