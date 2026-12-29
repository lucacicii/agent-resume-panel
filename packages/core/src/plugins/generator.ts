import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { validateAgentPluginManifest } from "./manifest";
import { hashPluginDirectory } from "./loader";
import {
  pluginDirs,
  readPluginStoreState,
  setActivePluginVersion,
  writePluginStoreState
} from "./store";
import type {
  AgentAliasRule,
  AgentCapabilities,
  AgentCliSpec,
  AgentHomeSpec,
  AgentHookConfigFormat,
  AgentIconSpec,
  AgentMcpConfigFormat,
  AgentPluginManifest,
  AgentSettingDef,
  AgentTurnSchema,
  DeclarativeSyncSpec
} from "../providers/types";

export interface AgentPluginGenerationInput {
  id?: string;
  name: string;
  newSessionActionId?: string;
  newSessionLabelKey?: string;
  quickpickLabelKey?: string;
  quickpickDescriptionKey?: string;
  quickpickDescription?: string;
  handoffLabelKey?: string;
  handoffChannelLabelKey?: string;
  editorNewSessionLabelKey?: string;
  defaultNewSession?: boolean;
  defaultAcp?: boolean;
  runningSessionSubdir?: string;
  preserveStaleSync?: boolean;
  label: string;
  description?: string;
  version?: string;
  aliases?: AgentAliasRule[];
  home?: AgentHomeSpec;
  sync?: DeclarativeSyncSpec;
  turnSchema?: AgentTurnSchema;
  cli?: AgentCliSpec;
  acp?: {
    command: string;
    args?: string[];
    description?: string;
    supportsHandoff?: boolean;
    clientCapabilitiesMeta?: Record<string, unknown>;
    labelKey?: string;
    descriptionKey?: string;
    settingsTitleKey?: string;
    settingsDescriptionKey?: string;
    settingsCommandDescriptionKey?: string;
    settingsArgsDescriptionKey?: string;
    extraPathDirs?: string[];
    steeringPaths?: string[];
  };
  mcp?: {
    clientId?: string;
    label?: string;
    format?: AgentMcpConfigFormat;
    configPath?: string;
    detectPaths?: string[];
    order?: number;
  };
  hook?: {
    clientId?: string;
    label?: string;
    format?: AgentHookConfigFormat;
    event?: string;
    configPath?: string;
    detectPaths?: string[];
    order?: number;
  };
  settings?: AgentSettingDef[];
  capabilities?: Partial<AgentCapabilities>;
}

export interface GeneratedPluginArtifacts {
  manifest: AgentPluginManifest;
  files: Record<string, string>;
}

const ICON_PALETTE = [
  "#2563EB",
  "#7C3AED",
  "#0891B2",
  "#059669",
  "#D97706",
  "#DC2626",
  "#DB2777",
  "#4F46E5",
  "#0D9488",
  "#9333EA",
  "#CA8A04",
  "#B91C1C"
];

function derivePluginId(input: AgentPluginGenerationInput): string {
  const base = (input.id ?? input.name).trim().toLowerCase();
  let id = base
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 40);
  if (!id || !/^[a-z0-9]/.test(id)) {
    id = `agent-${id || "custom"}`.slice(0, 40);
  }
  return id;
}

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case "\"": return "&quot;";
      default: return "&apos;";
    }
  });
}

function buildIcon(id: string, label: string): { icon: AgentIconSpec; svg: string } {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  }
  const color = ICON_PALETTE[hash % ICON_PALETTE.length];
  const letter = escapeXml((label.trim()[0] ?? id[0] ?? "A").toUpperCase());
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">`,
    `  <rect x="2" y="2" width="20" height="20" rx="5" fill="${color}"/>`,
    `  <text x="12" y="16.5" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="12" font-weight="700" fill="#FFFFFF">${letter}</text>`,
    `</svg>`,
    ""
  ].join("\n");
  return {
    icon: { kind: "color", file: `${id}.svg`, codicon: "terminal" },
    svg
  };
}

export function generateExternalPluginArtifacts(
  input: AgentPluginGenerationInput
): GeneratedPluginArtifacts {
  const id = derivePluginId(input);
  const version = (input.version?.trim() || "1.0.0").replace(/[^0-9A-Za-z._-]/g, "-");
  if (!version || version === "." || version === "..") {
    throw new Error(`Invalid plugin version "${input.version ?? ""}".`);
  }
  const { icon, svg } = buildIcon(id, input.label);
  const raw: Record<string, unknown> = {
    apiVersion: 1,
    version,
    id,
    label: input.label,
    ...(input.newSessionActionId ? { newSessionActionId: input.newSessionActionId } : {}),
    ...(input.newSessionLabelKey ? { newSessionLabelKey: input.newSessionLabelKey } : {}),
    ...(input.quickpickLabelKey ? { quickpickLabelKey: input.quickpickLabelKey } : {}),
    ...(input.quickpickDescriptionKey ? { quickpickDescriptionKey: input.quickpickDescriptionKey } : {}),
    ...(input.quickpickDescription ? { quickpickDescription: input.quickpickDescription } : {}),
    ...(input.handoffLabelKey ? { handoffLabelKey: input.handoffLabelKey } : {}),
    ...(input.handoffChannelLabelKey ? { handoffChannelLabelKey: input.handoffChannelLabelKey } : {}),
    ...(input.editorNewSessionLabelKey ? { editorNewSessionLabelKey: input.editorNewSessionLabelKey } : {}),
    ...(input.defaultNewSession ? { defaultNewSession: true } : {}),
    ...(input.defaultAcp ? { defaultAcp: true } : {}),
    ...(input.runningSessionSubdir ? { runningSessionSubdir: input.runningSessionSubdir } : {}),
    ...(input.preserveStaleSync ? { preserveStaleSync: true } : {}),
    ...(input.description ? { description: input.description } : {}),
    icon: { kind: icon.kind, file: icon.file, codicon: icon.codicon },
    ...(input.aliases?.length ? { aliases: input.aliases } : {}),
    ...(input.home ? { home: input.home } : {}),
    ...(input.settings?.length ? { settings: input.settings } : {}),
    ...(input.sync ? { sync: input.sync } : {}),
    ...(input.turnSchema ? { turnSchema: input.turnSchema } : {}),
    ...(input.cli ? { cli: input.cli } : {}),
    ...(input.acp
      ? {
          acp: {
            launch: { command: input.acp.command, args: input.acp.args ?? [] },
            description: input.acp.description ?? `${input.label} ACP agent`,
            supportsHandoff: input.acp.supportsHandoff !== false,
            ...(input.acp.clientCapabilitiesMeta
              ? { clientCapabilitiesMeta: input.acp.clientCapabilitiesMeta }
              : {}),
            ...(input.acp.labelKey ? { labelKey: input.acp.labelKey } : {}),
            ...(input.acp.descriptionKey ? { descriptionKey: input.acp.descriptionKey } : {}),
            ...(input.acp.settingsTitleKey ? { settingsTitleKey: input.acp.settingsTitleKey } : {}),
            ...(input.acp.settingsDescriptionKey ? { settingsDescriptionKey: input.acp.settingsDescriptionKey } : {}),
            ...(input.acp.settingsCommandDescriptionKey
              ? { settingsCommandDescriptionKey: input.acp.settingsCommandDescriptionKey }
              : {}),
            ...(input.acp.settingsArgsDescriptionKey
              ? { settingsArgsDescriptionKey: input.acp.settingsArgsDescriptionKey }
              : {}),
            ...(input.acp.extraPathDirs?.length ? { extraPathDirs: input.acp.extraPathDirs } : {}),
            ...(input.acp.steeringPaths?.length ? { steeringPaths: input.acp.steeringPaths } : {})
          }
        }
      : {}),
    ...(input.mcp
      ? {
          mcp: {
            ...(input.mcp.clientId ? { clientId: input.mcp.clientId } : {}),
            label: input.mcp.label ?? input.label,
            format: input.mcp.format ?? "json-mcpServers",
            ...(input.mcp.configPath ? { configPath: input.mcp.configPath } : {}),
            ...(input.mcp.detectPaths?.length ? { detectPaths: input.mcp.detectPaths } : {}),
            ...(typeof input.mcp.order === "number" ? { order: input.mcp.order } : {})
          }
        }
      : {}),
    ...(input.hook
      ? {
          hook: {
            ...(input.hook.clientId ? { clientId: input.hook.clientId } : {}),
            label: input.hook.label ?? input.label,
            format: input.hook.format ?? "json-claude-settings",
            ...(input.hook.event ? { event: input.hook.event } : {}),
            ...(input.hook.configPath ? { configPath: input.hook.configPath } : {}),
            ...(input.hook.detectPaths?.length ? { detectPaths: input.hook.detectPaths } : {}),
            ...(typeof input.hook.order === "number" ? { order: input.hook.order } : {})
          }
        }
      : {}),
    ...(input.capabilities ? { capabilities: input.capabilities } : {})
  };
  const manifest = validateAgentPluginManifest(raw, `generated:${id}`);
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const code = [
    `// Code plugin generated by Agent Resume Panel from MCP harness "${input.name}".`,
    `// Edit hooks below to add custom behavior; manifest describes declarative capabilities.`,
    `// Supported hooks: cli, sync, rename, preview, terminal, mcp, acp, handoff (custom channel), search, extension.`,
    `const manifest = require("./manifest.json");`,
    ``,
    `const hooks = {};`,
    ``,
    `module.exports = { manifest, hooks };`,
    ``
  ].join("\n");
  const files: Record<string, string> = {
    "manifest.json": manifestJson,
    "plugin.cjs": code,
    [`assets/${icon.file}`]: svg
  };
  return { manifest, files };
}

export async function writeGeneratedExternalPlugin(
  panelHome: string,
  input: AgentPluginGenerationInput
): Promise<{ manifest: AgentPluginManifest; dir: string; version: string; files: string[] }> {
  const { manifest, files } = generateExternalPluginArtifacts(input);
  const { pluginsRoot } = pluginDirs(panelHome);
  const dir = path.join(pluginsRoot, manifest.id, manifest.version);
  await fsp.mkdir(dir, { recursive: true });
  const written: string[] = [];
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, content, "utf8");
    written.push(target);
  }
  setActivePluginVersion(panelHome, manifest.id, manifest.version);
  const contentHash = hashPluginDirectory(dir);
  const state = readPluginStoreState(panelHome);
  state.pending[manifest.id] = {
    version: manifest.version,
    contentHash,
    dir,
    reason: "awaiting-approval"
  };
  writePluginStoreState(panelHome, state);
  return { manifest, dir, version: manifest.version, files: written };
}

export function getGeneratedPluginIcon(manifest: AgentPluginManifest, dir: string): string | undefined {
  const filePath = path.join(dir, "assets", manifest.icon.file);
  return fs.existsSync(filePath) ? filePath : undefined;
}
