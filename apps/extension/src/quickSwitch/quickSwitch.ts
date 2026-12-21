import * as vscode from "vscode";
import { AgentSession } from "../history";
import { queryRecentSessionsPage } from "../catalog/query";
import { t } from "../i18n";
import { buildProjectFilterScope, matchesProjectScope, type ProjectFilterScope } from "../filter/projectFilter";
import { sessionQuickPickLabel, SessionTreeProvider } from "../tree/sessionTree";
import { pickResumeTarget, resumeSession } from "../preview/resumeActions";
import { isActiveRuntimeState, SessionRuntimeStatus } from "../status/types";
import { relativeTime } from "../util/relativeTime";

export const QUICK_SWITCH_CONTEXT = "agentResume.quickSwitchActive";

type Scope = "all" | "workspace";

interface SwitcherItem extends vscode.QuickPickItem {
  session: AgentSession;
  inWorkspace: boolean;
  active: boolean;
}

export interface QuickSwitchDeps {
  dbPath: string;
  openSession: (session: AgentSession) => void | Promise<void>;
  openPreview: (session: AgentSession) => void | Promise<void>;
}

interface ActiveQuickSwitchAction {
  preview: () => void | Promise<void>;
  pickTarget: () => void | Promise<void>;
  toggleScope: () => void;
}

// Stack so overlapping pickers do not leave commands bound to a disposed one.
const activeActions: ActiveQuickSwitchAction[] = [];

/** Alt+Enter while the switcher is open. Registered as a command in extension.ts. */
export function handleQuickSwitchPreview(): void | Promise<void> {
  return activeActions.at(-1)?.preview();
}

/** Cmd/Ctrl+Enter while the switcher is open. Registered as a command in extension.ts. */
export function handleQuickSwitchPickTarget(): void | Promise<void> {
  return activeActions.at(-1)?.pickTarget();
}

/** Option+Left/Right while the switcher is open. */
export function handleQuickSwitchToggleScope(): void {
  activeActions.at(-1)?.toggleScope();
}

async function loadSessions(
  deps: Pick<QuickSwitchDeps, "dbPath">,
  projectFilter?: ProjectFilterScope,
  limit = 1000
): Promise<AgentSession[]> {
  try {
    const page = await queryRecentSessionsPage(deps.dbPath, { limit, offset: 0, projectFilter });
    return page.sessions;
  } catch {
    return [];
  }
}

/**
 * Keyboard-first MRU switcher. Enter resumes with the default target,
 * Alt+Enter previews, Cmd/Ctrl+Enter picks a resume target, and the scope
 * button (or Option+Left/Right) toggles between all sessions and this workspace.
 */
export async function quickSwitchSession(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  deps: QuickSwitchDeps
): Promise<void> {
  const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
  const scope = roots.length > 0 ? buildProjectFilterScope(roots) : undefined;
  const [sessions, workspaceSessions] = await Promise.all([
    loadSessions(deps),
    scope ? loadSessions(deps, scope) : Promise.resolve([])
  ]);
  const fallback = tree.getSessions();
  const primary = mergeSessions(sessions, workspaceSessions);
  const all = primary.length > 0 ? mergeSessions(primary, fallback) : fallback;
  if (all.length === 0) {
    void vscode.window.showInformationMessage(t("quickSwitch.noSessions"));
    return;
  }
  const inWorkspace = (session: AgentSession): boolean =>
    Boolean(scope && matchesProjectScope(session.projectPath || session.nativeProjectPath, scope));

  const rank = (session: AgentSession): number => {
    const status = tree.getRuntimeStatus(session);
    if (status && isActiveRuntimeState(status.state)) {
      return 0;
    }
    return inWorkspace(session) ? 1 : 2;
  };

  const toItems = (current: Scope): SwitcherItem[] => {
    const list = current === "workspace" ? all.filter(inWorkspace) : all;
    return list
      .map((session) => {
        const base = sessionQuickPickLabel(session);
        const status = tree.getRuntimeStatus(session);
        const active = Boolean(status && isActiveRuntimeState(status.state));
        const prefix = active && status ? `$(${activeCodicon(status)}) ` : "";
        return {
          ...base,
          label: `${prefix}${base.label}`,
          description: [base.description, relativeTime(session.updatedAt)].filter(Boolean).join("  ·  "),
          session,
          inWorkspace: inWorkspace(session),
          active
        } as SwitcherItem;
      })
      .sort((a, b) => {
        const rankDelta = rank(a.session) - rank(b.session);
        return rankDelta !== 0 ? rankDelta : b.session.updatedAt - a.session.updatedAt;
      });
  };

  let currentScope: Scope = all.some(inWorkspace) ? "workspace" : "all";
  const picker = vscode.window.createQuickPick<SwitcherItem>();
  picker.title = t("quickSwitch.title");
  picker.placeholder = t("quickSwitch.placeHolder");
  picker.matchOnDescription = true;
  picker.matchOnDetail = true;
  picker.ignoreFocusOut = true;

  let scopeButton: vscode.QuickInputButton;
  const applyScope = (): void => {
    picker.items = toItems(currentScope);
    if (scope) {
      scopeButton = {
        iconPath: new vscode.ThemeIcon(currentScope === "workspace" ? "folder-opened" : "globe"),
        tooltip: t("quickSwitch.scopeToggle")
      };
      picker.buttons = [scopeButton];
    } else {
      picker.buttons = [];
    }
  };
  applyScope();

  await new Promise<void>((resolve) => {
    let settled = false;
    let action: ActiveQuickSwitchAction | undefined;
    const disposables: vscode.Disposable[] = [];
    const finish = (handler?: (session: AgentSession) => void | Promise<void>): void => {
      if (settled) {
        return;
      }
      settled = true;
      const picked = picker.activeItems[0]?.session;
      if (action) {
        const index = activeActions.indexOf(action);
        if (index >= 0) {
          activeActions.splice(index, 1);
        }
        action = undefined;
      }
      if (activeActions.length === 0) {
        void vscode.commands.executeCommand("setContext", QUICK_SWITCH_CONTEXT, false);
      }
      picker.dispose();
      disposables.forEach((disposable) => disposable.dispose());
      if (picked && handler) {
        void Promise.resolve(handler(picked)).catch((err) => {
          console.error("Quick Switch action failed:", err);
        });
      }
      resolve();
    };

    const openDefault = (session: AgentSession): void | Promise<void> => deps.openSession(session);

    action = {
      preview: () => finish((session) => deps.openPreview(session)),
      pickTarget: () =>
        finish(async (session) => {
          if (session.provider === "chat") {
            await deps.openSession(session);
            return;
          }
          const target = await pickResumeTarget(session);
          if (target) {
            await resumeSession(session, target, context);
          }
        }),
      toggleScope: () => {
        if (!scope) {
          return;
        }
        currentScope = currentScope === "all" ? "workspace" : "all";
        applyScope();
      }
    };
    activeActions.push(action);

    disposables.push(
      picker.onDidTriggerButton((button) => {
        if (scope && button === scopeButton) {
          action?.toggleScope();
        }
      }),
      picker.onDidAccept(() => finish(openDefault)),
      picker.onDidHide(() => finish())
    );

    void vscode.commands.executeCommand("setContext", QUICK_SWITCH_CONTEXT, true);
    picker.show();
  });
}

/** Resume the most recently updated session of the current workspace, no picker. */
export async function resumeRecentSession(
  context: vscode.ExtensionContext,
  tree: SessionTreeProvider,
  deps: Pick<QuickSwitchDeps, "dbPath" | "openSession">
): Promise<void> {
  const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
  if (roots.length === 0) {
    void vscode.window.showInformationMessage(t("quickSwitch.noWorkspace"));
    return;
  }
  const scope = buildProjectFilterScope(roots);
  const sessions = await loadSessions(deps, scope, 1);
  const fallback = tree.getSessions();
  const candidates = sessions.length > 0 ? mergeSessions(sessions, fallback) : fallback;
  const recent = candidates
    .filter((session) => matchesProjectScope(session.projectPath || session.nativeProjectPath, scope))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (!recent) {
    void vscode.window.showInformationMessage(t("quickSwitch.noWorkspaceSessions"));
    return;
  }
  await deps.openSession(recent);
}

function mergeSessions(primary: AgentSession[], fallback: AgentSession[]): AgentSession[] {
  const merged = new Map<string, AgentSession>();
  for (const session of [...fallback, ...primary]) {
    merged.set(`${session.provider}:${session.id}`, session);
  }
  return [...merged.values()];
}

function activeCodicon(status: SessionRuntimeStatus): string {
  switch (status.state) {
    case "working":
      return "sync~spin";
    case "needs_input":
    case "error":
      return "warning";
    default:
      return "play-circle";
  }
}
