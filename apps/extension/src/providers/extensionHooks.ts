import * as vscode from "vscode";
import type { AgentSession } from "../history";
import { openAlmaThread, openNewAlmaSession } from "../terminal/almaApp";
import { openClaudeCodePanelResumeFlow, shouldResumeClaudeInPanel } from "../terminal/claudeCodePanel";
import {
  getCodexResumeMode,
  openCodexIdePanelResumeFlow,
  shouldResumeCodexInIdePanel
} from "../terminal/codexIdePanel";

export interface ExtensionResumeHookContext {
  extensionContext?: vscode.ExtensionContext;
  openCodexAppResumeTerminal: (session: AgentSession, context?: vscode.ExtensionContext) => void;
}

export interface ExtensionNewSessionHookContext {
  initialText?: string;
  copySelectionForNewAgent: (text: string) => Promise<void>;
}

/**
 * Optional VS Code host-layer hooks for providers with non-standard desktop/IDE integrations.
 * Standard CLI/ACP agents do NOT need an ExtensionAgentHook.
 */
export interface ExtensionAgentHook {
  id: string;
  /** Runs BEFORE Herdr auto-resume check (e.g. desktop-only agents like alma / cursor-ide). */
  openResumeBeforeHerdr?: (
    session: AgentSession,
    ctx: ExtensionResumeHookContext
  ) => boolean;
  /** Runs AFTER Herdr auto-resume check, before default VS Code terminal fallback. */
  openResumeAfterHerdr?: (
    session: AgentSession,
    ctx: ExtensionResumeHookContext
  ) => boolean;
  /** Runs before default CLI new-session terminal launch. */
  openNewSession?: (
    projectPath: string,
    ctx: ExtensionNewSessionHookContext
  ) => boolean;
  /** Host-only session menu actions exposed for this provider in the sidebar. */
  sessionMenuActions?: (ctx: { codexIdePanelEnabled: boolean }) => string[];
}

class ExtensionAgentHookRegistry {
  private readonly hooks = new Map<string, ExtensionAgentHook>();

  register(hook: ExtensionAgentHook): void {
    this.hooks.set(hook.id, hook);
  }

  get(providerId: string): ExtensionAgentHook | undefined {
    return this.hooks.get(providerId);
  }
}

export const extensionAgentHooks = new ExtensionAgentHookRegistry();

extensionAgentHooks.register({
  id: "cursor-ide",
  openResumeBeforeHerdr: () => {
    vscode.window.showInformationMessage(
      "Grok Build Desktop (Cursor) chat resume is unavailable; open this project in Grok Build Desktop (Cursor) to continue."
    );
    return true;
  }
});

extensionAgentHooks.register({
  id: "alma",
  openResumeBeforeHerdr: (session) => {
    void openAlmaThread(session);
    return true;
  },
  openNewSession: (projectPath, ctx) => {
    if (ctx.initialText) {
      void ctx.copySelectionForNewAgent(ctx.initialText);
    }
    void openNewAlmaSession(projectPath);
    return true;
  }
});

extensionAgentHooks.register({
  id: "claude",
  openResumeAfterHerdr: (session, ctx) => {
    if (shouldResumeClaudeInPanel()) {
      void openClaudeCodePanelResumeFlow(session, ctx.extensionContext);
      return true;
    }
    return false;
  },
  sessionMenuActions: () => ["openInClaudeCodePanel"]
});

extensionAgentHooks.register({
  id: "codex",
  openResumeAfterHerdr: (session, ctx) => {
    if (shouldResumeCodexInIdePanel()) {
      void openCodexIdePanelResumeFlow(session, ctx.extensionContext);
      return true;
    }
    if (getCodexResumeMode() === "app") {
      ctx.openCodexAppResumeTerminal(session, ctx.extensionContext);
      return true;
    }
    return false;
  },
  sessionMenuActions: (ctx) => [
    "openInCodexApp",
    ...(ctx.codexIdePanelEnabled ? ["openInCodexIdePanel"] : [])
  ]
});
