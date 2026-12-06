import * as vscode from "vscode";
import { t } from "../i18n";

export type ProjectMenuAction =
  | "favorite"
  | "setProjectAlias"
  | "openFolder"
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

const DEFAULT_MAIN_ACTIONS: ProjectMenuAction[] = ["openFolder", "newCodexSession", "newClaudeSession"];

const CONFIG_KEY = "projectMenu.mainActions";
const ORDER_CONFIG_KEY = "projectMenu.itemOrder";

export function getProjectMenuActionLabels(): Record<ProjectMenuAction, string> {
  return {
    favorite: t("menu.project.favorite"),
    setProjectAlias: t("menu.project.setProjectAlias"),
    openFolder: t("menu.openFolder"),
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

export interface ProjectMenuEditorState {
  order: ProjectMenuAction[];
  mainActions: ProjectMenuAction[];
  allActions: ProjectMenuAction[];
  labels: Record<ProjectMenuAction, string>;
  defaultMainActions: ProjectMenuAction[];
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

type MenuContextValue = string | boolean | undefined;

const MAIN_MENU_SLOT_START = 1;
const MAIN_MENU_SLOT_COUNT = ALL_PROJECT_MENU_ACTIONS.length;
const MORE_MENU_SLOT_START = 0;
const MORE_MENU_SLOT_COUNT = ALL_PROJECT_MENU_ACTIONS.length;

/** Last values actually written to VS Code context state, for diffing. */
const appliedProjectMenuContext = new Map<string, MenuContextValue>();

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

export async function applyProjectMenuContext(
  mainActions: ProjectMenuAction[],
  itemOrder: ProjectMenuAction[] = ALL_PROJECT_MENU_ACTIONS
): Promise<void> {
  if (!menuContextsEnabled()) {
    return;
  }
  const normalized = normalizeMainActions(mainActions);
  const mainSet = new Set(normalized);
  const orderedItems = normalizeItemOrder(itemOrder);
  const moreActions = orderedItems.filter((action) => !mainSet.has(action));

  // Final slot values directly (no clear-to-undefined pre-pass), diffed against the last
  // applied state, written in parallel instead of 2×N+2×N serial IPC round-trips.
  const updates = new Map<string, MenuContextValue>();
  for (const action of ALL_PROJECT_MENU_ACTIONS) {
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

  await applyContextValues(appliedProjectMenuContext, updates);
}

export function buildProjectMenuEditorState(
  mainActions: ProjectMenuAction[],
  itemOrder: ProjectMenuAction[] = ALL_PROJECT_MENU_ACTIONS
): ProjectMenuEditorState {
  const normalized = normalizeMainActions(mainActions);
  const order = normalizeItemOrder(itemOrder);

  return {
    order,
    mainActions: normalized,
    allActions: ALL_PROJECT_MENU_ACTIONS,
    labels: getProjectMenuActionLabels(),
    defaultMainActions: [...DEFAULT_MAIN_ACTIONS]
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

function contextKey(action: ProjectMenuAction): string {
  return `agentResume.projectMenu.main.${action}`;
}

function mainSlotKey(slot: number): string {
  return `agentResume.projectMenu.at${slot}`;
}

function moreSlotKey(slot: number): string {
  return `agentResume.projectMenu.moreAt${slot}`;
}
