import * as vscode from "vscode";
import { t } from "../i18n";

export type SessionMenuAction =
  | "copyResumeCommand"
  | "openProject"
  | "openInGhostty"
  | "previewSession"
  | "renameSession"
  | "archiveSession"
  | "autoRenameSession"
  | "setGtdStatus"
  | "openSessionNote"
  | "deleteSessionNote";

export const ALL_SESSION_MENU_ACTIONS: SessionMenuAction[] = [
  "copyResumeCommand",
  "openProject",
  "openInGhostty",
  "previewSession",
  "renameSession",
  "archiveSession",
  "autoRenameSession",
  "setGtdStatus",
  "openSessionNote",
  "deleteSessionNote"
];

const DEFAULT_MAIN_SESSION_ACTIONS: SessionMenuAction[] = [
  "copyResumeCommand",
  "openProject",
  "previewSession",
  "renameSession"
];

const CONFIG_KEY = "sessionMenu.mainActions";
const ORDER_CONFIG_KEY = "sessionMenu.itemOrder";

export function getSessionMenuActionLabels(): Record<SessionMenuAction, string> {
  return {
    copyResumeCommand: t("menu.session.copyResumeCommand"),
    openProject: t("menu.session.openProject"),
    openInGhostty: t("menu.session.openInGhostty"),
    previewSession: t("menu.session.previewSession"),
    renameSession: t("menu.session.renameSession"),
    archiveSession: t("menu.session.archiveSession"),
    autoRenameSession: t("menu.session.autoRenameSession"),
    setGtdStatus: t("menu.session.setGtdStatus"),
    openSessionNote: t("menu.session.openNote"),
    deleteSessionNote: t("menu.session.deleteNote")
  };
}

export interface SessionMenuEditorState {
  order: SessionMenuAction[];
  mainActions: SessionMenuAction[];
  allActions: SessionMenuAction[];
  labels: Record<SessionMenuAction, string>;
  defaultMainActions: SessionMenuAction[];
}

export function loadMainSessionActions(config: vscode.WorkspaceConfiguration): SessionMenuAction[] {
  const stored = config.get<string[]>(CONFIG_KEY, DEFAULT_MAIN_SESSION_ACTIONS);
  return normalizeMainSessionActions(stored);
}

export async function saveMainSessionActions(
  config: vscode.WorkspaceConfiguration,
  actions: SessionMenuAction[]
): Promise<void> {
  await config.update(CONFIG_KEY, normalizeMainSessionActions(actions), vscode.ConfigurationTarget.Global);
}

type MenuContextValue = string | boolean | undefined;

const MAIN_MENU_SLOT_START = 1;
const MAIN_MENU_SLOT_COUNT = ALL_SESSION_MENU_ACTIONS.length;
const MORE_MENU_SLOT_START = 0;
const MORE_MENU_SLOT_COUNT = ALL_SESSION_MENU_ACTIONS.length;

/** Last values actually written to VS Code context state, for diffing. */
const appliedSessionMenuContext = new Map<string, MenuContextValue>();

/**
 * Menu `when` clauses only gate the legacy tree views. In webview-only mode the writes are
 * pure startup cost (each setContext re-evaluates every menu entry), so skip them entirely;
 * switching the mode re-applies via the configuration listener.
 */
function menuContextsEnabled(): boolean {
  return (
    vscode.workspace.getConfiguration("agentResume").get<string>("sidebarViewMode", "webview") !==
    "webview"
  );
}

async function applyContextValues(
  applied: Map<string, MenuContextValue>,
  updates: Map<string, MenuContextValue>
): Promise<void> {
  const pending: Array<Thenable<unknown>> = [];
  for (const [key, value] of updates) {
    if (applied.has(key) && applied.get(key) === value) {
      continue;
    }
    applied.set(key, value);
    pending.push(vscode.commands.executeCommand("setContext", key, value));
  }
  await Promise.all(pending);
}

export function loadSessionItemOrder(config: vscode.WorkspaceConfiguration): SessionMenuAction[] {
  const stored = config.get<string[]>(ORDER_CONFIG_KEY, []);
  const normalized = normalizeSessionItemOrder(stored);
  return normalized.length > 0 ? normalized : ALL_SESSION_MENU_ACTIONS;
}

export async function saveSessionItemOrder(
  config: vscode.WorkspaceConfiguration,
  order: SessionMenuAction[]
): Promise<void> {
  await config.update(ORDER_CONFIG_KEY, normalizeSessionItemOrder(order), vscode.ConfigurationTarget.Global);
}

export async function applySessionMenuContext(
  mainActions: SessionMenuAction[],
  itemOrder: SessionMenuAction[] = ALL_SESSION_MENU_ACTIONS
): Promise<void> {
  if (!menuContextsEnabled()) {
    return;
  }
  const normalized = normalizeMainSessionActions(mainActions);
  const mainSet = new Set(normalized);
  const orderedItems = normalizeSessionItemOrder(itemOrder);
  const moreActions = orderedItems.filter((action) => !mainSet.has(action));

  // Final slot values directly (no clear-to-undefined pre-pass), diffed against the last
  // applied state, written in parallel instead of 2×N+2×N serial IPC round-trips.
  const updates = new Map<string, MenuContextValue>();
  for (const action of ALL_SESSION_MENU_ACTIONS) {
    updates.set(contextKey(action), mainSet.has(action));
  }
  for (let slot = 0; slot < MAIN_MENU_SLOT_COUNT; slot++) {
    updates.set(
      mainSlotKey(MAIN_MENU_SLOT_START + slot),
      slot < normalized.length ? normalized[slot] : undefined
    );
  }
  for (let slot = 0; slot < MORE_MENU_SLOT_COUNT; slot++) {
    updates.set(
      moreSlotKey(MORE_MENU_SLOT_START + slot),
      slot < moreActions.length ? moreActions[slot] : undefined
    );
  }

  await applyContextValues(appliedSessionMenuContext, updates);
}

export function buildSessionMenuEditorState(
  mainActions: SessionMenuAction[],
  itemOrder: SessionMenuAction[] = ALL_SESSION_MENU_ACTIONS
): SessionMenuEditorState {
  const normalized = normalizeMainSessionActions(mainActions);
  const order = normalizeSessionItemOrder(itemOrder);

  return {
    order,
    mainActions: normalized,
    allActions: ALL_SESSION_MENU_ACTIONS,
    labels: getSessionMenuActionLabels(),
    defaultMainActions: [...DEFAULT_MAIN_SESSION_ACTIONS]
  };
}

export function sessionItemOrderFromEditorState(order: string[]): SessionMenuAction[] {
  return normalizeSessionItemOrder(order);
}

export function mainSessionActionsFromEditorState(order: string[], checkedIds: string[]): SessionMenuAction[] {
  const checkedSet = new Set(checkedIds.filter(isSessionMenuAction));
  const output: SessionMenuAction[] = [];
  const seen = new Set<SessionMenuAction>();

  for (const entry of order) {
    if (!isSessionMenuAction(entry) || !checkedSet.has(entry) || seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    output.push(entry);
  }

  return output;
}

function normalizeSessionActionId(value: string): string {
  return value === "removeSessionFromPanel" ? "archiveSession" : value;
}

function normalizeMainSessionActions(actions: string[]): SessionMenuAction[] {
  const seen = new Set<SessionMenuAction>();
  const output: SessionMenuAction[] = [];

  for (const raw of actions) {
    const entry = normalizeSessionActionId(raw);
    if (!isSessionMenuAction(entry) || seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    output.push(entry);
  }

  return output;
}

function isSessionMenuAction(value: string): value is SessionMenuAction {
  return ALL_SESSION_MENU_ACTIONS.includes(value as SessionMenuAction);
}

function normalizeSessionItemOrder(order: string[]): SessionMenuAction[] {
  const seen = new Set<SessionMenuAction>();
  const output: SessionMenuAction[] = [];

  for (const raw of order) {
    const entry = normalizeSessionActionId(raw);
    if (!isSessionMenuAction(entry) || seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    output.push(entry);
  }

  for (const action of ALL_SESSION_MENU_ACTIONS) {
    if (!seen.has(action)) {
      output.push(action);
    }
  }

  return output;
}

function contextKey(action: SessionMenuAction): string {
  return `agentResume.sessionMenu.main.${action}`;
}

function mainSlotKey(slot: number): string {
  return `agentResume.sessionMenu.at${slot}`;
}

function moreSlotKey(slot: number): string {
  return `agentResume.sessionMenu.moreAt${slot}`;
}
