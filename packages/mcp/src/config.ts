import * as fs from "node:fs";
import {
  PluginManager,
  catalogDbPath,
  expandHome,
  providerRegistry,
  resolvePanelHome,
  resolvePluginSettings,
  searchIndexDbPath,
  settingsPath,
  type AgentSessionSyncOptions,
  type PluginLoadReport,
  type ResolvedPluginSettings
} from "@agent-resume/core";

export type McpCatalogSyncOptions = Omit<
  AgentSessionSyncOptions,
  "dbPath" | "panelHome" | "stalePolicy"
>;

export interface McpResolvedPaths {
  panelHome: string;
  catalogDbPath: string;
  searchIndexDbPath: string;
  /** Resolved homes/options for all registered plugins (built-in + approved external). */
  pluginSettings: ResolvedPluginSettings;
  /**
   * Optional provider home/filter config used for offline incremental catalog sync.
   * Populated by resolveMcpPaths(); omit in unit tests to avoid scanning real host agent dirs.
   */
  catalogSyncOptions?: McpCatalogSyncOptions;
}

type PanelSettingsRecord = Record<string, unknown>;

function readJsonFileSync(filePath: string): PanelSettingsRecord {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as PanelSettingsRecord)
      : {};
  } catch {
    return {};
  }
}

let mcpPluginManager: PluginManager | undefined;
let mcpPluginPanelHome: string | undefined;

/** Load previously approved external plugins into the global registry for this MCP process. */
export async function initializeMcpExternalAgentPlugins(panelHome: string): Promise<PluginLoadReport> {
  if (!mcpPluginManager || mcpPluginPanelHome !== panelHome) {
    await mcpPluginManager?.dispose();
    mcpPluginManager = new PluginManager({
      panelHome,
      registry: providerRegistry,
      host: "mcp"
    });
    mcpPluginPanelHome = panelHome;
  }
  return mcpPluginManager.reload();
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
  const legacyHomes =
    localSettings.agentHomes &&
    typeof localSettings.agentHomes === "object" &&
    !Array.isArray(localSettings.agentHomes)
      ? (localSettings.agentHomes as Record<string, unknown>)
      : undefined;
  const pluginSettings = resolvePluginSettings(
    providerRegistry,
    (key) => (localSettings[key] !== undefined ? localSettings[key] : legacyHomes?.[key])
  );

  return {
    panelHome,
    catalogDbPath: customCatalogDb || catalogDbPath(panelHome),
    searchIndexDbPath: searchIndexDbPath(panelHome),
    pluginSettings,
    catalogSyncOptions: { pluginSettings }
  };
}
