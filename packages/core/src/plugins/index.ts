import type { AgentPluginHooks, AgentPluginManifest, AgentPluginModule, ResolvedAgentPlugin } from "../providers/types";
import type { ProviderRegistry } from "../providers/registry";
import { compileDeclarativeRuntime } from "./compiler";

import * as codex from "./generated/codex";
import * as claude from "./generated/claude";
import * as agy from "./generated/agy";
import * as grok from "./generated/grok";
import * as opencode from "./generated/opencode";
import * as pi from "./generated/pi";
import * as prime from "./generated/prime";
import * as omp from "./generated/omp";
import * as cursor from "./generated/cursor";
import * as cursorIde from "./generated/cursor-ide";
import * as alma from "./generated/alma";
import * as chat from "./generated/chat";

export interface BundledPluginRecord {
  module: AgentPluginModule;
  sourcePath: string;
}

const GENERATED_MODULES: Array<{ file: string; mod: { manifest: AgentPluginManifest; hooks: AgentPluginHooks } }> = [
  { file: "generated/codex.ts", mod: codex },
  { file: "generated/claude.ts", mod: claude },
  { file: "generated/agy.ts", mod: agy },
  { file: "generated/grok.ts", mod: grok },
  { file: "generated/opencode.ts", mod: opencode },
  { file: "generated/pi.ts", mod: pi },
  { file: "generated/prime.ts", mod: prime },
  { file: "generated/omp.ts", mod: omp },
  { file: "generated/cursor.ts", mod: cursor },
  { file: "generated/cursor-ide.ts", mod: cursorIde },
  { file: "generated/alma.ts", mod: alma },
  { file: "generated/chat.ts", mod: chat }
];

const BUNDLED_RECORDS = GENERATED_MODULES.map(({ file, mod }) => ({
  file,
  manifest: mod.manifest,
  module: mod
}));

export const BUNDLED_AGENT_PLUGINS: readonly ResolvedAgentPlugin[] = BUNDLED_RECORDS.map(({ manifest, module }) => ({
  manifest,
  hooks: compileDeclarativeRuntime(manifest, module.hooks),
  source: "builtin" as const
}));

export const BUILTIN_AGENT_PLUGINS: readonly ResolvedAgentPlugin[] = BUNDLED_AGENT_PLUGINS;

export function registerBuiltinAgentPlugins(registry: ProviderRegistry): void {
  for (const plugin of BUNDLED_AGENT_PLUGINS) {
    if (!registry.has(plugin.manifest.id)) {
      registry.register(plugin);
    }
  }
}

export function getBundledPluginById(id: string): BundledPluginRecord | undefined {
  const record = BUNDLED_RECORDS.find((p) => p.manifest.id === id);
  if (!record) return undefined;
  return {
    module: { manifest: record.manifest, hooks: record.module.hooks },
    sourcePath: record.file
  };
}

export {
  generateExternalPluginArtifacts,
  writeGeneratedExternalPlugin,
  type AgentPluginGenerationInput,
  type GeneratedPluginArtifacts
} from "./generator";
export { loadAgentPluginFromDirectory, hashPluginDirectory, type LoadedAgentPluginModule } from "./loader";
export { validateAgentPluginManifest, normalizeAgentPluginManifest, AGENT_PLUGIN_API_VERSION } from "./manifest";
export { compileDeclarativeRuntime, mergePluginHooks } from "./compiler";
export { PluginManager, type PluginLoadInfo, type PluginLoadReport, type PluginManagerEntry, type PluginManagerOptions } from "./manager";
export {
  RESERVED_PLUGIN_SETTING_KEYS,
  getPluginHomeSettingKey,
  getPluginPhysicalSettingKeys,
  getPluginSettingPhysicalKey,
  normalizePluginSettingValue,
  resolvePluginSettings,
  type ResolvePluginSettingsOptions,
  type ResolvedPluginSettingValue,
  type ResolvedPluginSettings
} from "./settings";
export * from "./store";
export {
  checkAgentPlugin,
  checkAgentPlugins,
  firstCommandToken,
  resolveExecutablePath,
  type PluginHealthCheck,
  type PluginHealthReport,
  type PluginHealthStatus,
  type PluginSelfCheckOptions
} from "./health";
