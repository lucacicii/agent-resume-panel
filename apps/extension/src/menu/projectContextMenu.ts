import * as vscode from "vscode";
import { t } from "../i18n";

export type ProjectMenuAction =
  | "favorite"
  | "setProjectAlias"
  | "openFolder"
  | "openTerminal"
  | "openProject"
  | "openInGhostty"
  | "newChatSession"
  | "newCodexSession"
  | "newClaudeSession"
  | "newAgySession"
  | "newGrokSession"
  | "newOpenCodeSession"
  | "newPiSession"
  | "newPrimeSession"
  | "newOmpSession"
  | "newAlmaSession"
  | "newCodexAppSession"
  | "openProjectNote"
  | "deleteProjectNote"
  | "archiveProject";

export const ALL_PROJECT_MENU_ACTIONS: ProjectMenuAction[] = [
  "openFolder",
  "openTerminal",
  "favorite",
  "setProjectAlias",
  "openProject",
  "openInGhostty",
  "newChatSession",
  "newCodexSession",
  "newClaudeSession",
  "newAgySession",
  "newGrokSession",
  "newOpenCodeSession",
  "newPiSession",
  "newPrimeSession",
  "newOmpSession",
  "newAlmaSession",
  "newCodexAppSession",
  "openProjectNote",
  "deleteProjectNote",
  "archiveProject"
];

const DEFAULT_MAIN_ACTIONS: ProjectMenuAction[] = [
  "openFolder",
  "openTerminal",
  "newCodexSession",
  "newClaudeSession"
];

const CONFIG_KEY = "projectMenu.mainActions";
const ORDER_CONFIG_KEY = "projectMenu.itemOrder";

export function getProjectMenuActionLabels(): Record<ProjectMenuAction, string> {
  return {
    favorite: t("menu.project.favorite"),
    setProjectAlias: t("menu.project.setProjectAlias"),
    openFolder: t("menu.openFolder"),
    openTerminal: t("menu.project.openTerminal"),
    openProject: t("menu.project.openProject"),
    openInGhostty: t("menu.project.openInGhostty"),
    newChatSession: t("menu.project.newChatSession"),
    newCodexSession: t("menu.project.newCodexSession"),
    newClaudeSession: t("menu.project.newClaudeSession"),
    newAgySession: t("menu.project.newAgySession"),
    newGrokSession: t("menu.project.newGrokSession"),
    newOpenCodeSession: t("menu.project.newOpenCodeSession"),
    newPiSession: t("menu.project.newPiSession"),
    newPrimeSession: t("menu.project.newPrimeSession"),
    newOmpSession: t("menu.project.newOmpSession"),
    newAlmaSession: t("menu.project.newAlmaSession"),
    newCodexAppSession: t("menu.project.newCodexAppSession"),
    openProjectNote: t("menu.project.openNote"),
    deleteProjectNote: t("menu.project.deleteNote"),
    archiveProject: t("menu.project.archiveProject")
  };
}

export interface ProjectMenuEditorGroup {
  id: "newAgent" | "other";
  title: string;
  hint: string;
  actions: ProjectMenuAction[];
}

export interface ProjectMenuEditorState {
  order: ProjectMenuAction[];
  mainActions: ProjectMenuAction[];
  allActions: ProjectMenuAction[];
  labels: Record<ProjectMenuAction, string>;
  defaultMainActions: ProjectMenuAction[];
  groups: ProjectMenuEditorGroup[];
}

export function loadMainActions(config: vscode.WorkspaceConfiguration): ProjectMenuAction[] {
  const stored = config.get<string[]>(CONFIG_KEY, DEFAULT_MAIN_ACTIONS);
  return normalizeMainActions(stored);
}

export async function saveMainActions(
  config: vscode.WorkspaceConfiguration,
  actions: ProjectMenuAction[]
): Promise<void> {
  await config.update(CONFIG_KEY, normalizeMainActions(actions), vscode.ConfigurationTarget.Global);
}

export function loadItemOrder(config: vscode.WorkspaceConfiguration): ProjectMenuAction[] {
  const stored = config.get<string[]>(ORDER_CONFIG_KEY, []);
  const normalized = normalizeItemOrder(stored);
  return normalized.length > 0 ? normalized : ALL_PROJECT_MENU_ACTIONS;
}

export async function saveItemOrder(
  config: vscode.WorkspaceConfiguration,
  order: ProjectMenuAction[]
): Promise<void> {
  await config.update(ORDER_CONFIG_KEY, normalizeItemOrder(order), vscode.ConfigurationTarget.Global);
}

export function buildProjectMenuEditorState(
  mainActions: ProjectMenuAction[],
  itemOrder: ProjectMenuAction[] = ALL_PROJECT_MENU_ACTIONS
): ProjectMenuEditorState {
  const normalized = normalizeMainActions(mainActions);
  const order = normalizeItemOrder(itemOrder);

  const newAgentActions: ProjectMenuAction[] = [];
  const otherActions: ProjectMenuAction[] = [];
  // New-session actions always render in the New Session submenu.
  // Keep in sync with isProjectNewSessionAction in media/sidebarPanel.js.
  for (const action of ALL_PROJECT_MENU_ACTIONS) {
    (action.startsWith("new") && action.endsWith("Session") ? newAgentActions : otherActions).push(action);
  }

  return {
    order,
    mainActions: normalized,
    allActions: ALL_PROJECT_MENU_ACTIONS,
    labels: getProjectMenuActionLabels(),
    defaultMainActions: [...DEFAULT_MAIN_ACTIONS],
    groups: [
      {
        id: "newAgent",
        title: t("webview.settings.projectMenuGroupNewAgent"),
        hint: t("webview.settings.projectMenuGroupNewAgentHint"),
        actions: newAgentActions
      },
      {
        id: "other",
        title: t("webview.settings.projectMenuGroupOther"),
        hint: t("webview.settings.projectMenuGroupOtherHint"),
        actions: otherActions
      }
    ]
  };
}

export function itemOrderFromEditorState(order: string[]): ProjectMenuAction[] {
  return normalizeItemOrder(order);
}

export function mainActionsFromEditorState(order: string[], checkedIds: string[]): ProjectMenuAction[] {
  const checkedSet = new Set(checkedIds.filter(isProjectMenuAction));
  const output: ProjectMenuAction[] = [];
  const seen = new Set<ProjectMenuAction>();

  for (const entry of order) {
    if (!isProjectMenuAction(entry) || !checkedSet.has(entry) || seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    output.push(entry);
  }

  return output;
}

export function normalizeMainActions(actions: string[]): ProjectMenuAction[] {
  const seen = new Set<ProjectMenuAction>();
  const output: ProjectMenuAction[] = [];

  for (const entry of actions) {
    if (!isProjectMenuAction(entry) || seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    output.push(entry);
  }

  return output;
}

function isProjectMenuAction(value: string): value is ProjectMenuAction {
  return ALL_PROJECT_MENU_ACTIONS.includes(value as ProjectMenuAction);
}

function normalizeItemOrder(order: string[]): ProjectMenuAction[] {
  const seen = new Set<ProjectMenuAction>();
  const output: ProjectMenuAction[] = [];

  for (const entry of order) {
    if (!isProjectMenuAction(entry) || seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    output.push(entry);
  }

  for (const action of ALL_PROJECT_MENU_ACTIONS) {
    if (!seen.has(action)) {
      output.push(action);
    }
  }

  return output;
}
