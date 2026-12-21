import * as vscode from "vscode";
import { t } from "../i18n";
import {
  loadMenuSettings,
  MenuSettings,
  MenuSettingsSpec,
  menuSettingsFromLegacy,
  saveMenuSettings
} from "./menuSettings";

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
const ACTIONS_CONFIG_KEY = "sessionMenu.actions";

export type SessionMenuSettings = MenuSettings<SessionMenuAction>;

function sessionMenuSettingsSpec(): MenuSettingsSpec<SessionMenuAction> {
  return {
    actionsKey: ACTIONS_CONFIG_KEY,
    legacyMainKey: CONFIG_KEY,
    legacyOrderKey: ORDER_CONFIG_KEY,
    defaultMainActions: DEFAULT_MAIN_SESSION_ACTIONS,
    defaultOrder: ALL_SESSION_MENU_ACTIONS,
    normalizeMainActions: normalizeMainSessionActions,
    normalizeOrder: normalizeSessionItemOrder
  };
}

export function sessionMenuSettingsFromLegacy(
  mainActions: string[],
  itemOrder: string[]
): SessionMenuSettings {
  return menuSettingsFromLegacy(sessionMenuSettingsSpec(), mainActions, itemOrder);
}

export function loadSessionMenuSettings(config: vscode.WorkspaceConfiguration): SessionMenuSettings {
  return loadMenuSettings(config, sessionMenuSettingsSpec());
}

export async function saveSessionMenuSettings(
  config: vscode.WorkspaceConfiguration,
  settings: SessionMenuSettings
): Promise<void> {
  await saveMenuSettings(config, sessionMenuSettingsSpec(), settings);
}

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
  actions: SessionMenuSettings;
  allActions: SessionMenuAction[];
  labels: Record<SessionMenuAction, string>;
  defaultMainActions: SessionMenuAction[];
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
    actions: sessionMenuSettingsFromLegacy(normalized, order),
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
