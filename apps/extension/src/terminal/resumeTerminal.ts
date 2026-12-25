import * as vscode from "vscode";
import { providerRegistry } from "@agent-resume/core/extension";
import { AgentProvider, AgentSession } from "../history";
import { insertTerminalText } from "./terminalInput";
import { repairOmpSessionBeforeResume } from "./ompSessionRepair";
import { openInGhostty } from "./ghosttyTerminal";
import { editorWebviewTerminalHost, terminalPanelViewProvider } from "./terminalPanelView";
import { resumeTerminalSetting, terminalLocation, terminalLocationSetting } from "./terminalLocation";
import { t } from "../i18n";
import { buildNewSessionCommand, buildResumeCommand } from "./commandBuilder";
import { openCodexAppSession } from "./codexApp";
import { extensionAgentHooks } from "../providers/extensionHooks";
import {
  ensureNewSessionInHerdr,
  launchCommandInHerdr,
  openHerdrResume,
  prefillHerdrTerminal,
  shouldAutoResumeInHerdr
} from "./herdrTerminal";

export { buildNewSessionCommand, buildResumeCommand };

const resumeTerminals = new Map<string, vscode.Terminal>();
const resumeTerminalSessions = new Map<vscode.Terminal, AgentSession>();
let closeTerminalListener: vscode.Disposable | undefined;
let localNewSessionSeq = 0;

export async function openSessionResume(session: AgentSession, context?: vscode.ExtensionContext): Promise<void> {
  await repairOmpSessionBeforeResume(session);
  const hook = extensionAgentHooks.get(session.provider);
  const hookCtx = { extensionContext: context, openCodexAppResumeTerminal };
  if (hook?.openResumeBeforeHerdr?.(session, hookCtx)) {
    return;
  }
  if (shouldAutoResumeInHerdr(session)) {
    await openHerdrResume(session, context);
    return;
  }
  if (hook?.openResumeAfterHerdr?.(session, hookCtx)) {
    return;
  }

  const setting = resumeTerminalSetting();
  if (setting === "ghostty") {
    await openInGhostty(session);
    return;
  }
  if (setting === "webview") {
    openResumeWebviewTerminal(session, context);
    return;
  }

  openResumeTerminal(session, context);
}

export function openResumeWebviewTerminal(
  session: AgentSession,
  context?: vscode.ExtensionContext
): void {
  const terminalKey = resumeTerminalKey(session);
  const title = t(
    "terminal.nameResume",
    providerRegistry.labelOf(session.provider),
    truncate(session.title, 32)
  );
  const options = {
    key: terminalKey,
    title,
    cwd: session.projectPath || undefined,
    command: buildResumeCommand(session),
    provider: session.provider,
    projectPath: session.projectPath ?? "",
    onFallbackToNative: () => openResumeTerminal(session, context)
  };
  if (terminalLocationSetting() === "panel") {
    terminalPanelViewProvider.openLocal(options);
    return;
  }
  editorWebviewTerminalHost.openLocal(options);
}

export function openResumeTerminal(session: AgentSession, context?: vscode.ExtensionContext): void {
  void showImageSupportHint(context);

  const terminalKey = resumeTerminalKey(session);
  const existingTerminal = resumeTerminals.get(terminalKey);
  if (existingTerminal) {
    existingTerminal.show();
    return;
  }

  ensureCloseTerminalListener();

  const terminal = vscode.window.createTerminal({
    name: t("terminal.nameResume", providerRegistry.labelOf(session.provider), truncate(session.title, 32)),
    cwd: session.projectPath || undefined,
    location: terminalLocation(),
    isTransient: false
  });

  resumeTerminals.set(terminalKey, terminal);
  resumeTerminalSessions.set(terminal, session);
  terminal.show();
  terminal.sendText(buildResumeCommand(session), true);
}

export interface ResumeTerminalNoteTarget {
  id: string;
  label: string;
  provider: string;
  projectPath: string;
  terminal?: vscode.Terminal;
  insertText(text: string): Promise<boolean>;
}

export function listResumeTerminalNoteTargets(): ResumeTerminalNoteTarget[] {
  const targets: ResumeTerminalNoteTarget[] = [];
  for (const [terminal, session] of resumeTerminalSessions) {
    if (terminal.exitStatus !== undefined) {
      continue;
    }
    targets.push({
      id: `terminal:${session.provider}:${session.id}`,
      label: terminal.name,
      provider: session.provider,
      projectPath: session.projectPath ?? "",
      terminal,
      insertText: (text: string) => insertTerminalText(terminal, text)
    });
  }
  for (const webviewTarget of editorWebviewTerminalHost.listLocalNoteTargets()) {
    targets.push(webviewTarget);
  }
  for (const panelTarget of terminalPanelViewProvider.listLocalNoteTargets()) {
    targets.push(panelTarget);
  }
  return targets;
}

export function openCodexAppResumeTerminal(session: AgentSession, context?: vscode.ExtensionContext): void {
  void showImageSupportHint(context);
  void openCodexAppSession(session);
}

export function openNewSessionTerminal(
  provider: AgentProvider,
  projectPath: string,
  context?: vscode.ExtensionContext,
  initialText?: string
): void {
  if (
    extensionAgentHooks.get(provider)?.openNewSession?.(projectPath, {
      initialText,
      copySelectionForNewAgent
    })
  ) {
    return;
  }
  const command = buildNewSessionCommand(provider, projectPath);
  void (async () => {
    try {
      if (await ensureNewSessionInHerdr(projectPath)) {
        const launched = await launchCommandInHerdr({
          cwd: projectPath,
          command,
          name: `${provider}-new`,
          labels: projectPath ? { workspace: projectPath } : undefined
        });
        if (launched.launched) {
          if (initialText) {
            await new Promise<void>((resolve) => setTimeout(resolve, 1200));
            const inserted = launched.prefillAddress
              ? await prefillHerdrTerminal(launched.prefillAddress, initialText)
              : false;
            if (!inserted) {
              await copySelectionForNewAgent(initialText);
            }
          }
          return;
        }
      }
    } catch (error) {
      console.error("[agent-resume-panel] Failed to launch new session in Herdr, falling back:", error);
    }
    openFallbackNewSessionTerminal(provider, projectPath, command, context, initialText);
  })();
}

async function copySelectionForNewAgent(text: string): Promise<void> {
  await vscode.env.clipboard.writeText(text);
  vscode.window.showInformationMessage(t("notification.selectionCopiedForNewAgent"));
}

function openFallbackNewSessionTerminal(
  provider: AgentProvider,
  projectPath: string,
  command: string,
  context?: vscode.ExtensionContext,
  initialText?: string
): void {
  const openNative = (): void => {
    void showImageSupportHint(context);

    const terminal = vscode.window.createTerminal({
      name: t("terminal.nameNewSession", providerRegistry.labelOf(provider)),
      cwd: projectPath || undefined,
      location: terminalLocation(),
      isTransient: false
    });

    terminal.show();
    terminal.sendText(command, true);
    if (initialText) {
      void (async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 1000));
        await insertTerminalText(terminal, initialText);
      })();
    }
  };

  if (resumeTerminalSetting() === "webview") {
    const options = {
      key: `new:${provider}:${Date.now().toString(36)}:${++localNewSessionSeq}`,
      title: t("terminal.nameNewSession", providerRegistry.labelOf(provider)),
      cwd: projectPath || undefined,
      command,
      initialText,
      provider,
      projectPath,
      onFallbackToNative: openNative
    };
    if (terminalLocationSetting() === "panel") {
      terminalPanelViewProvider.openLocal(options);
    } else {
      editorWebviewTerminalHost.openLocal(options);
    }
    return;
  }

  openNative();
}


function ensureCloseTerminalListener(): void {
  if (closeTerminalListener) {
    return;
  }

  closeTerminalListener = vscode.window.onDidCloseTerminal((closedTerminal) => {
    resumeTerminalSessions.delete(closedTerminal);
    for (const [key, terminal] of resumeTerminals) {
      if (terminal === closedTerminal) {
        resumeTerminals.delete(key);
        break;
      }
    }
  });
}

function resumeTerminalKey(session: AgentSession): string {
  return `${session.provider}:${session.id}`;
}

async function showImageSupportHint(context?: vscode.ExtensionContext): Promise<void> {
  const config = vscode.workspace.getConfiguration("agentResume");
  if (!config.get<boolean>("enableVsCodeTerminalImagesHint", true)) {
    return;
  }
  if (context?.globalState.get<boolean>("agentResume.vscodeImagesHintShown")) {
    return;
  }

  await context?.globalState.update("agentResume.vscodeImagesHintShown", true);
  vscode.window.showInformationMessage(t("notification.vscodeTerminalImagesHint"));
}


function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  return `${value.slice(0, maxLength - 1)}...`;
}
