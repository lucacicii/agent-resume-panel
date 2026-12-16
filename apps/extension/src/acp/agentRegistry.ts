import { providerRegistry } from "@agent-resume/core/extension";
import { getDefaultAcpAgentLaunch } from "@agent-resume/acp-host";
import type { AcpAgentProvider } from "./types";

export { getDefaultAcpAgentLaunch };

export function getAcpAgentOptions(): Array<{
  label: string;
  description: string;
  labelKey?: string;
  descriptionKey?: string;
  provider: AcpAgentProvider;
}> {
  return providerRegistry.acpPlugins().map((plugin) => {
    const acp = plugin.manifest.acp!;
    return {
      label: `$(${plugin.manifest.icon.codicon}) ${plugin.manifest.label}`,
      description: acp.description,
      ...(acp.labelKey ? { labelKey: acp.labelKey } : {}),
      ...(acp.descriptionKey ? { descriptionKey: acp.descriptionKey } : {}),
      provider: plugin.manifest.id as AcpAgentProvider
    };
  });
}
