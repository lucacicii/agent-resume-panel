import * as vscode from "vscode";
import { AgentProvider, AgentSession } from "../history";
import { insertTerminalText } from "./terminalInput";
import { t } from "../i18n";
import { openClaudeCodePanelResumeFlow, shouldResumeClaudeInPanel } from "./claudeCodePanel";
import {
  getCodexResumeMode,
  openCodexIdePanelResumeFlow,
  shouldResumeCodexInIdePanel
} from "./codexIdePanel";
import { buildNewSessionCommand, buildResumeCommand } from "./commandBuilder";
import { openAlmaThread, openNewAlmaSession } from "./almaApp";
import { openCodexAppSession } from "./codexApp";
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

export function openSessionResume(session: AgentSession, context?: vscode.ExtensionContext): void {
  if (session.provider === "cursor-ide") {
    vscode.window.showInformationMessage("Grok Build Desktop (Cursor) chat resume is unavailable; open this project in Grok Build Desktop (Cursor) to continue.");
    return;
  }
  if (session.provider === "alma") {
    void openAlmaThread(session);
    return;
  }
  if (shouldAutoResumeInHerdr(session)) {
    void openHerdrResume(session, context);
    return;
  }
  if (session.provider === "claude" && shouldResumeClaudeInPanel()) {
    void openClaudeCodePanelResumeFlow(session, context);
    return;
  }

  if (session.provider === "codex" && shouldResumeCodexInIdePanel()) {
    void openCodexIdePanelResumeFlow(session, context);
    return;
  }

  if (session.provider === "codex" && getCodexResumeMode() === "app") {
    openCodexAppResumeTerminal(session, context);
    return;
  }

  openResumeTerminal(session, context);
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
    name: t("terminal.nameResume", providerLabel(session.provider), truncate(session.title, 32)),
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
  terminal: vscode.Terminal;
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
  if (provider === "alma") {
    if (initialText) {
      void copySelectionForNewAgent(initialText);
    }
    void openNewAlmaSession(projectPath);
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
  void showImageSupportHint(context);

  const terminal = vscode.window.createTerminal({
    name: t("terminal.nameNewSession", providerLabel(provider)),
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
}

function terminalLocation(): vscode.TerminalOptions["location"] {
  const config = vscode.workspace.getConfiguration("agentResume");
  const configured = config.get<string>("terminalLocation", "editorBeside");
  if (configured === "panel") {
    return vscode.TerminalLocation.Panel;
  }

  return {
    viewColumn: vscode.ViewColumn.Beside
  };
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

function providerLabel(provider: AgentSession["provider"]): string {
  if (provider === "codex") {
    return t("terminal.providerLabelCodex");
  }
  if (provider === "agy") {
    return t("terminal.providerLabelAgy");
  }
  if (provider === "grok") {
    return t("terminal.providerLabelGrok");
  }
  if (provider === "opencode") {
    return t("terminal.providerLabelOpencode");
  }
  if (provider === "pi") {
    return t("terminal.providerLabelPi");
  }
  if (provider === "prime") {
    return t("terminal.providerLabelPrime");
  }
  if (provider === "omp") {
    return t("terminal.providerLabelOmp");
  }
  if (provider === "cursor") {
    return "Cursor CLI";
  }
  if (provider === "cursor-ide") {
    return "Grok Build Desktop (Cursor)";
  }
  if (provider === "alma") {
    return "Alma";
  }
  return t("terminal.providerLabelClaude");
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  return `${value.slice(0, maxLength - 1)}...`;
}
