import * as vscode from "vscode";

export interface MenuSettings<Action extends string> {
  order: Action[];
  mainActions: Action[];
}

export interface MenuSettingsSpec<Action extends string> {
  actionsKey: string;
  legacyMainKey: string;
  legacyOrderKey: string;
  defaultMainActions: Action[];
  defaultOrder: Action[];
  normalizeMainActions(actions: string[]): Action[];
  normalizeOrder(order: string[]): Action[];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry): entry is string => typeof entry === "string");
}

function filterStrings(value: unknown[]): string[] {
  return value.filter((entry): entry is string => typeof entry === "string");
}

function explicitConfigValue(config: vscode.WorkspaceConfiguration, key: string): unknown {
  const inspected = config.inspect?.(key);
  return (
    inspected?.workspaceFolderValue ??
    inspected?.workspaceValue ??
    inspected?.globalValue ??
    inspected?.globalLanguageValue
  );
}

export function menuSettingsFromLegacy<Action extends string>(
  spec: MenuSettingsSpec<Action>,
  mainActions: string[],
  itemOrder: string[]
): MenuSettings<Action> {
  const main = spec.normalizeMainActions(mainActions);
  const mainSet = new Set(main);
  const rest = spec.normalizeOrder(itemOrder).filter((action) => !mainSet.has(action));
  return { order: [...main, ...rest], mainActions: main };
}

function normalizeMenuSettings<Action extends string>(
  spec: MenuSettingsSpec<Action>,
  settings: { order: readonly string[]; mainActions: readonly string[] }
): MenuSettings<Action> {
  return {
    order: spec.normalizeOrder([...settings.order]),
    mainActions: spec.normalizeMainActions([...settings.mainActions])
  };
}

function parseMenuSettings<Action extends string>(
  spec: MenuSettingsSpec<Action>,
  raw: unknown
): MenuSettings<Action> | undefined {
  if (isStringArray(raw)) {
    return menuSettingsFromLegacy(spec, raw, raw);
  }
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const value = raw as { order?: unknown; mainActions?: unknown; actions?: unknown };
  const hasOrder = Array.isArray(value.order);
  const order = hasOrder ? filterStrings(value.order as unknown[]) : [];
  const mainActions = Array.isArray(value.mainActions)
    ? filterStrings(value.mainActions)
    : Array.isArray(value.actions)
      ? filterStrings(value.actions)
      : [];
  return hasOrder
    ? normalizeMenuSettings<Action>(spec, { mainActions, order })
    : menuSettingsFromLegacy(spec, mainActions, order);
}

export function loadMenuSettings<Action extends string>(
  config: vscode.WorkspaceConfiguration,
  spec: MenuSettingsSpec<Action>
): MenuSettings<Action> {
  const current = parseMenuSettings(spec, explicitConfigValue(config, spec.actionsKey));
  if (current) {
    return current;
  }
  const legacyMain = explicitConfigValue(config, spec.legacyMainKey);
  const legacyOrder = explicitConfigValue(config, spec.legacyOrderKey);
  if (Array.isArray(legacyMain) || Array.isArray(legacyOrder)) {
    return menuSettingsFromLegacy(
      spec,
      Array.isArray(legacyMain) ? filterStrings(legacyMain) : spec.defaultMainActions,
      Array.isArray(legacyOrder) ? filterStrings(legacyOrder) : []
    );
  }
  return (
    parseMenuSettings(spec, config.get(spec.actionsKey)) ??
    menuSettingsFromLegacy(spec, spec.defaultMainActions, spec.defaultOrder)
  );
}

export async function saveMenuSettings<Action extends string>(
  config: vscode.WorkspaceConfiguration,
  spec: MenuSettingsSpec<Action>,
  settings: MenuSettings<Action>
): Promise<void> {
  const normalized = normalizeMenuSettings(spec, settings);
  await config.update(spec.actionsKey, normalized, vscode.ConfigurationTarget.Global);
  await config.update(spec.legacyMainKey, undefined, vscode.ConfigurationTarget.Global);
  await config.update(spec.legacyOrderKey, undefined, vscode.ConfigurationTarget.Global);
}
