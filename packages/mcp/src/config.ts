import * as fs from "node:fs";
import {
  DEFAULT_AGENT_HOMES,
  catalogDbPath,
  defaultAlmaHome,
  defaultCursorIdeUserDataHome,
  expandHome,
  resolvePanelHome,
  searchIndexDbPath,
  settingsPath,
  type AgentSessionSyncOptions
} from "@agent-resume/core";

export type McpCatalogSyncOptions = Omit<
  AgentSessionSyncOptions,
  "dbPath" | "panelHome" | "stalePolicy"
>;

export interface McpResolvedPaths {
  panelHome: string;
  catalogDbPath: string;
  searchIndexDbPath: string;
  antigravityHome: string;
  opencodeHome: string;
  almaHome?: string;
  /**
   * Optional provider home/filter config used for offline incremental catalog sync.
   * Populated by resolveMcpPaths(); omit in unit tests to avoid scanning real host agent dirs.
   */
  catalogSyncOptions?: McpCatalogSyncOptions;
}

interface PanelSettingsSubset {
  panelHome?: unknown;
  catalogDbPath?: unknown;
  codexHome?: unknown;
  claudeHome?: unknown;
  antigravityHome?: unknown;
  grokHome?: unknown;
  opencodeHome?: unknown;
  piHome?: unknown;
  primeHome?: unknown;
  ompHome?: unknown;
  cursorHome?: unknown;
  cursorIdeUserDataHome?: unknown;
  almaHome?: unknown;
  maxItems?: unknown;
  syncMaxItems?: unknown;
  showArchivedCodex?: unknown;
  showArchivedOpenCode?: unknown;
  showSubagentCodex?: unknown;
  showSubagentGrok?: unknown;
  showArchivedCursorIde?: unknown;
  showSubagentCursorIde?: unknown;
  showIncognitoAlma?: unknown;
  showSubagentAlma?: unknown;
  showTempWorkspaceAlma?: unknown;
}

function readJsonFileSync(filePath: string): PanelSettingsSubset {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as PanelSettingsSubset) : {};
  } catch {
    return {};
  }
}

function resolveHomeSetting(raw: unknown, fallback: string): string {
  if (typeof raw === "string" && raw.trim()) {
    return expandHome(raw.trim());
  }
  return expandHome(fallback);
}

function readBoolSetting(raw: unknown, fallback: boolean): boolean {
  return typeof raw === "boolean" ? raw : fallback;
}

function readIntSetting(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(min, Math.min(Math.floor(raw), max));
  }
  return fallback;
}

export function resolveMcpPaths(explicitPanelHome?: string): McpResolvedPaths {
  const defaultHome = resolvePanelHome();
  const rootSettings = readJsonFileSync(settingsPath(defaultHome));
  const settingsPanelHome =
    typeof rootSettings.panelHome === "string" && rootSettings.panelHome.trim()
      ? rootSettings.panelHome.trim()
      : undefined;

  const panelHome = resolvePanelHome(
    explicitPanelHome?.trim() ||
      process.env.AGENT_RESUME_PANEL_HOME?.trim() ||
      settingsPanelHome
  );

  const localSettings =
    panelHome === defaultHome ? rootSettings : readJsonFileSync(settingsPath(panelHome));

  const customCatalogDb =
    typeof localSettings.catalogDbPath === "string" && localSettings.catalogDbPath.trim()
      ? expandHome(localSettings.catalogDbPath.trim())
      : undefined;

  const codexHome = resolveHomeSetting(localSettings.codexHome, DEFAULT_AGENT_HOMES.codexHome);
  const claudeHome = resolveHomeSetting(localSettings.claudeHome, DEFAULT_AGENT_HOMES.claudeHome);
  const antigravityHome = resolveHomeSetting(
    localSettings.antigravityHome,
    DEFAULT_AGENT_HOMES.antigravityHome
  );
  const grokHome = resolveHomeSetting(localSettings.grokHome, DEFAULT_AGENT_HOMES.grokHome);
  const opencodeHome = resolveHomeSetting(
    localSettings.opencodeHome,
    DEFAULT_AGENT_HOMES.opencodeHome
  );
  const piHome = resolveHomeSetting(localSettings.piHome, DEFAULT_AGENT_HOMES.piHome);
  const primeHome = resolveHomeSetting(localSettings.primeHome, DEFAULT_AGENT_HOMES.primeHome);
  const ompHome = resolveHomeSetting(localSettings.ompHome, DEFAULT_AGENT_HOMES.ompHome);
  const cursorHome = resolveHomeSetting(localSettings.cursorHome, DEFAULT_AGENT_HOMES.cursorHome);
  const cursorIdeUserDataHome = resolveHomeSetting(
    localSettings.cursorIdeUserDataHome,
    defaultCursorIdeUserDataHome()
  );
  const almaHome = resolveHomeSetting(localSettings.almaHome, defaultAlmaHome());

  const maxItems = Math.max(
    readIntSetting(localSettings.maxItems, 500, 50, 5000),
    readIntSetting(localSettings.syncMaxItems, 500, 50, 5000)
  );

  return {
    panelHome,
    catalogDbPath: customCatalogDb || catalogDbPath(panelHome),
    searchIndexDbPath: searchIndexDbPath(panelHome),
    antigravityHome,
    opencodeHome,
    almaHome,
    catalogSyncOptions: {
      codexHome,
      claudeHome,
      antigravityHome,
      grokHome,
      opencodeHome,
      piHome,
      primeHome,
      ompHome,
      cursorHome,
      cursorIdeUserDataHome,
      almaHome,
      maxItems,
      showArchivedCodex: readBoolSetting(localSettings.showArchivedCodex, true),
      showArchivedOpenCode: readBoolSetting(localSettings.showArchivedOpenCode, true),
      showSubagentCodex: readBoolSetting(localSettings.showSubagentCodex, false),
      showSubagentGrok: readBoolSetting(localSettings.showSubagentGrok, false),
      showArchivedCursorIde: readBoolSetting(localSettings.showArchivedCursorIde, false),
      showSubagentCursorIde: readBoolSetting(localSettings.showSubagentCursorIde, false),
      showIncognitoAlma: readBoolSetting(localSettings.showIncognitoAlma, false),
      showSubagentAlma: readBoolSetting(localSettings.showSubagentAlma, false),
      showTempWorkspaceAlma: readBoolSetting(localSettings.showTempWorkspaceAlma, false)
    }
  };
}
