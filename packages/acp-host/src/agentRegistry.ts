import { providerRegistry } from "@agent-resume/core";
import type { AcpAgentLaunchConfig, AcpAgentProvider } from "./types.js";

export function getAcpProviders(): AcpAgentProvider[] {
  return providerRegistry.acpPlugins().map((plugin) => plugin.manifest.id as AcpAgentProvider);
}

export function getProviderLabel(provider: string): string {
  return providerRegistry.labelOf(provider);
}

export function getDefaultAcpAgentLaunch(provider: string): AcpAgentLaunchConfig | undefined {
  const launch = providerRegistry.get(provider)?.manifest.acp?.launch;
  return launch ? { command: launch.command, args: [...launch.args] } : undefined;
}

export function isAcpAgentProvider(value: string): value is AcpAgentProvider {
  return Boolean(providerRegistry.get(value)?.manifest.acp);
}
