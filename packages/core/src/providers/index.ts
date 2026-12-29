import { registerBuiltinAgentPlugins } from "../plugins";
import { providerRegistry } from "./registry";

registerBuiltinAgentPlugins(providerRegistry);

export { ProviderRegistry, providerRegistry } from "./registry";
export { BUILTIN_AGENT_PLUGINS, registerBuiltinAgentPlugins } from "../plugins";
export {
  BUNDLED_AGENT_PLUGINS,
  PluginManager,
  generateExternalPluginArtifacts,
  pluginDirs,
  readPluginStoreState,
  validateAgentPluginManifest,
  writeGeneratedExternalPlugin,
  writePluginStoreState,
  checkAgentPlugin,
  checkAgentPlugins,
  firstCommandToken,
  resolveExecutablePath,
  type AgentPluginGenerationInput,
  type PluginHealthCheck,
  type PluginHealthReport,
  type PluginHealthStatus,
  type PluginSelfCheckOptions,
  type PluginLoadInfo,
  type PluginLoadReport,
  type PluginManagerEntry,
  type PluginManagerOptions,
  type PluginStoreState
} from "../plugins";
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
} from "../plugins/settings";
export {
  shellQuote,
  shellQuotePathForAtRef,
  type AgentAcpLaunchContext,
  type AgentAcpSpec,
  type AgentAliasRule,
  type AgentCapabilities,
  type AgentCliHandoffContext,
  type AgentCliSpec,
  type AgentHomeSpec,
  type AgentIconKind,
  type AgentIconSpec,
  type AgentHookConfigFormat,
  type AgentHookHooks,
  type AgentHookSpec,
  type AgentMcpConfigFormat,
  type AgentMcpEnv,
  type AgentMcpSpec,
  type AgentPlugin,
  type AgentPluginManifest,
  type AgentPluginHooks,
  type AgentPluginSelfCheckContext,
  type AgentPluginSelfCheckItem,
  type AgentPluginSelfCheckResult,
  type AgentSettingDef,
  type AgentSettingType,
  type AgentSettingValue,
  type ProviderSyncContext,
  type ProviderSyncResult,
  type ProviderSyncSession
} from "./types";
