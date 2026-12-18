import * as os from "node:os";
import * as vscode from "vscode";
import {
  checkAgentPlugins,
  providerRegistry,
  resolvePluginSettings,
  type PluginHealthCheck
} from "@agent-resume/core/extension";
import { panelHomeFromConfig } from "../acp/config";
import { readAgentResumeSetting } from "../llm/config";
import { loadPanelSettingsFile, type PanelSettingsFile } from "../settings/panelSettingsFile";
import type { ExtensionPluginHost } from "./pluginHost";

export type PluginHealthEntryStatus = "ok" | "warn" | "error" | "pending" | "disabled";

export interface PluginHealthEntryReport {
  id: string;
  label: string;
  version: string;
  source: "builtin" | "external";
  status: PluginHealthEntryStatus;
  checks: PluginHealthCheck[];
}

export interface PluginHealthOverview {
  generatedAt: number;
  panelHome: string;
  reports: PluginHealthEntryReport[];
  summary: {
    ok: number;
    warn: number;
    error: number;
    pending: number;
    disabled: number;
  };
}

let pluginHealthHost: ExtensionPluginHost | undefined;

export function setPluginHealthHost(host: ExtensionPluginHost | undefined): void {
  pluginHealthHost = host;
}

export function summarizePluginHealth(reports: readonly PluginHealthEntryReport[]): string {
  const count = (status: PluginHealthEntryStatus): number => reports.filter((report) => report.status === status).length;
  const parts = [`${count("ok")} ok`];
  if (count("warn") > 0) parts.push(`${count("warn")} warning${count("warn") === 1 ? "" : "s"}`);
  if (count("error") > 0) parts.push(`${count("error")} error${count("error") === 1 ? "" : "s"}`);
  if (count("pending") > 0) parts.push(`${count("pending")} pending approval`);
  if (count("disabled") > 0) parts.push(`${count("disabled")} disabled`);
  return `Plugin self-check: ${parts.join(", ")}`;
}

export async function runPluginSelfCheck(): Promise<PluginHealthOverview> {
  const panelHome = panelHomeFromConfig();
  let panel: PanelSettingsFile | undefined;
  try {
    panel = await loadPanelSettingsFile(panelHome);
  } catch {
    panel = undefined;
  }
  const readRaw = (key: string): unknown => readAgentResumeSetting<unknown>(key, panel?.[key]);
  const settings = resolvePluginSettings(providerRegistry, readRaw);
  const reportLines: string[] = [];
  const reports = await checkAgentPlugins(providerRegistry.all(), {
    panelHome,
    resolveHome: (plugin) =>
      settings.homes[plugin.manifest.id] ?? providerRegistry.resolveHome(plugin.manifest.id),
    optionsFor: (plugin) => settings.options[plugin.manifest.id] ?? {},
    runSmoke: true,
    projectPathForSmoke: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir(),
    log: (line) => reportLines.push(line)
  });

  const entries: PluginHealthEntryReport[] = reports.map((report) => ({
    id: report.id,
    label: report.label,
    version: report.version,
    source: report.source,
    status: report.status,
    checks: report.checks
  }));
  const loadedIds = new Set(entries.map((entry) => entry.id));

  const managerEntries = pluginHealthHost?.manager.listPlugins() ?? [];
  for (const entry of managerEntries) {
    if (loadedIds.has(entry.id)) continue;
    if (entry.status === "loaded") {
      entries.push({
        id: entry.id,
        label: entry.label,
        version: entry.version,
        source: "external",
        status: "error",
        checks: [{ id: "registry", status: "error", message: "Marked loaded but not registered in the provider registry" }]
      });
      continue;
    }
    if (entry.status === "pending") {
      entries.push({
        id: entry.id,
        label: entry.label,
        version: entry.version,
        source: "external",
        status: "pending",
        checks: [
          {
            id: "approval",
            status: "warn",
            message: "Awaiting trust approval. Reload the window and approve the trust prompt to load this plugin."
          }
        ]
      });
      continue;
    }
    if (entry.status === "disabled") {
      entries.push({
        id: entry.id,
        label: entry.label,
        version: entry.version,
        source: "external",
        status: "disabled",
        checks: [{ id: "enabled", status: "warn", message: "Plugin is disabled in plugins-state.json." }]
      });
      continue;
    }
    entries.push({
      id: entry.id,
      label: entry.label,
      version: entry.version,
      source: "external",
      status: "error",
      checks: [
        {
          id: "load",
          status: "error",
          message:
            entry.error ??
            (entry.status === "builtin-conflict"
              ? "Conflicts with a built-in provider; external plugin was not loaded."
              : "Plugin failed to load")
        }
      ]
    });
  }

  const summary = {
    ok: entries.filter((entry) => entry.status === "ok").length,
    warn: entries.filter((entry) => entry.status === "warn").length,
    error: entries.filter((entry) => entry.status === "error").length,
    pending: entries.filter((entry) => entry.status === "pending").length,
    disabled: entries.filter((entry) => entry.status === "disabled").length
  };
  const host = pluginHealthHost;
  if (host) {
    host.appendLog(`Plugin self-check (${new Date().toISOString()}) — ${summarizePluginHealth(entries)}`);
    for (const line of reportLines) {
      host.appendLog(line);
    }
  }
  return { generatedAt: Date.now(), panelHome, reports: entries, summary };
}

export async function checkPluginsCommand(openSettings: () => Promise<void>): Promise<void> {
  const overview = await runPluginSelfCheck();
  const hasIssues = overview.summary.warn + overview.summary.error + overview.summary.pending + overview.summary.disabled > 0;
  if (!hasIssues) {
    void vscode.window.showInformationMessage(summarizePluginHealth(overview.reports));
    return;
  }
  const action = "Open Plugin Health";
  const choice = await vscode.window.showWarningMessage(summarizePluginHealth(overview.reports), action);
  if (choice === action) {
    await openSettings();
  }
}
