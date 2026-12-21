import * as vscode from "vscode";
import { providerRegistry } from "@agent-resume/core/extension";
import { t } from "../i18n";
import {
  loadMenuSettings,
  MenuSettings,
  MenuSettingsSpec,
  menuSettingsFromLegacy,
  saveMenuSettings
} from "./menuSettings";

export type ProjectMenuAction = string;

const STATIC_PROJECT_MENU_ACTIONS: ProjectMenuAction[] = [
  "openFolder",
  "openTerminal",
  "favorite",
  "setProjectAlias",
  "openProject",
  "openInGhostty",
  "newChatSession",
  "newCodexAppSession",
  "openProjectNote",
  "deleteProjectNote",
  "archiveProject"
];

export function getAllProjectMenuActions(): ProjectMenuAction[] {
  const actions: ProjectMenuAction[] = [...STATIC_PROJECT_MENU_ACTIONS];
  const insertIndex = actions.indexOf("newChatSession");
  const pluginActions = providerRegistry
    .newSessionPlugins()
    .map((plugin) => plugin.manifest.newSessionActionId)
    .filter((action): action is string => typeof action === "string" && !actions.includes(action));
  actions.splice(insertIndex >= 0 ? insertIndex + 1 : actions.length, 0, ...pluginActions);
  return actions;
}

function isNewSessionAction(action: ProjectMenuAction): boolean {
  if (action === "newChatSession" || action === "newCodexAppSession") {
    return true;
  }
  return providerRegistry
    .newSessionPlugins()
    .some((plugin) => plugin.manifest.newSessionActionId === action);
}

const DEFAULT_MAIN_ACTIONS: ProjectMenuAction[] = [
  "openFolder",
  "openTerminal",
  "newCodexSession",
  "newClaudeSession"
];

const CONFIG_KEY = "projectMenu.mainActions";
const ORDER_CONFIG_KEY = "projectMenu.itemOrder";
const ACTIONS_CONFIG_KEY = "projectMenu.actions";

export type ProjectMenuSettings = MenuSettings<ProjectMenuAction>;

function projectMenuSettingsSpec(): MenuSettingsSpec<ProjectMenuAction> {
  return {
    actionsKey: ACTIONS_CONFIG_KEY,
    legacyMainKey: CONFIG_KEY,
    legacyOrderKey: ORDER_CONFIG_KEY,
    defaultMainActions: DEFAULT_MAIN_ACTIONS,
    defaultOrder: getAllProjectMenuActions(),
    normalizeMainActions,
    normalizeOrder: (order) => normalizeItemOrder(order)
  };
}

export function projectMenuSettingsFromLegacy(
  mainActions: string[],
  itemOrder: string[]
): ProjectMenuSettings {
  return menuSettingsFromLegacy(projectMenuSettingsSpec(), mainActions, itemOrder);
}

export function loadProjectMenuSettings(config: vscode.WorkspaceConfiguration): ProjectMenuSettings {
  return loadMenuSettings(config, projectMenuSettingsSpec());
}

export async function saveProjectMenuSettings(
  config: vscode.WorkspaceConfiguration,
  settings: ProjectMenuSettings
): Promise<void> {
  await saveMenuSettings(config, projectMenuSettingsSpec(), settings);
}

export function getProjectMenuActionLabels(): Record<ProjectMenuAction, string> {
  const labels: Record<ProjectMenuAction, string> = {
    favorite: t("menu.project.favorite"),
    setProjectAlias: t("menu.project.setProjectAlias"),
    openFolder: t("menu.openFolder"),
    openTerminal: t("menu.project.openTerminal"),
    openProject: t("menu.project.openProject"),
    openInGhostty: t("menu.project.openInGhostty"),
    newChatSession: t("menu.project.newChatSession"),
    newCodexAppSession: t("menu.project.newCodexAppSession"),
    openProjectNote: t("menu.project.openNote"),
    deleteProjectNote: t("menu.project.deleteNote"),
    archiveProject: t("menu.project.archiveProject")
  };
  for (const plugin of providerRegistry.newSessionPlugins()) {
    const action = plugin.manifest.newSessionActionId;
    if (action && !labels[action]) {
      labels[action] = plugin.manifest.newSessionLabelKey
        ? t(plugin.manifest.newSessionLabelKey)
        : plugin.manifest.label;
    }
  }
  return labels;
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
  settings: ProjectMenuSettings;
  allActions: ProjectMenuAction[];
  labels: Record<ProjectMenuAction, string>;
  defaultMainActions: ProjectMenuAction[];
  groups: ProjectMenuEditorGroup[];
}

export function buildProjectMenuEditorState(
  mainActions: ProjectMenuAction[],
  itemOrder: ProjectMenuAction[] = getAllProjectMenuActions()
): ProjectMenuEditorState {
  const normalized = normalizeMainActions(mainActions);
  const allActions = getAllProjectMenuActions();
  const order = normalizeItemOrder(itemOrder, allActions);

  const newAgentActions: ProjectMenuAction[] = [];
  const otherActions: ProjectMenuAction[] = [];
  // New-session actions always render in the New Session submenu.
  // Keep in sync with isProjectNewSessionAction in media/sidebarPanel.js.
  for (const action of allActions) {
    (isNewSessionAction(action) ? newAgentActions : otherActions).push(action);
  }

  return {
    order,
    mainActions: normalized,
    settings: projectMenuSettingsFromLegacy(normalized, order),
    allActions,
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
  return getAllProjectMenuActions().includes(value);
}

function normalizeItemOrder(
  order: string[],
  allActions: ProjectMenuAction[] = getAllProjectMenuActions()
): ProjectMenuAction[] {
  const seen = new Set<ProjectMenuAction>();
  const output: ProjectMenuAction[] = [];

  for (const entry of order) {
    if (!isProjectMenuAction(entry) || seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    output.push(entry);
  }

  for (const action of allActions) {
    if (!seen.has(action)) {
      output.push(action);
    }
  }

  return output;
}
