import { providerRegistry } from "@agent-resume/core/extension";
import { t } from "../i18n";
import { AcpAgentProvider } from "../acp/types";
import { HandoffDeliveryChannel, HandoffSource, HandoffTargetProvider } from "./types";

export function getHandoffTargetLabel(provider: HandoffTargetProvider): string {
  const plugin = providerRegistry.get(provider);
  if (plugin?.manifest.handoffLabelKey) {
    return t(plugin.manifest.handoffLabelKey);
  }
  return plugin?.manifest.label ?? provider;
}

export function getHandoffChannelLabel(channel: HandoffDeliveryChannel): string {
  if (channel === "acp") {
    return t("menu.handoff.channelAcp");
  }
  if (channel === "cli") {
    return t("menu.handoff.channelCli");
  }
  if (channel === "clipboard") {
    return t("menu.handoff.channelClipboard");
  }
  const plugin = providerRegistry
    .all()
    .find((candidate) => candidate.manifest.capabilities.handoffCustomChannel === channel);
  if (!plugin) {
    return providerRegistry.get(channel)?.manifest.label ?? channel;
  }
  if (plugin.manifest.handoffChannelLabelKey) {
    return t(plugin.manifest.handoffChannelLabelKey);
  }
  return plugin.manifest.label;
}

export function getCliHandoffTargets(): HandoffTargetProvider[] {
  return providerRegistry
    .handoffTargets()
    .map((plugin) => plugin.manifest.id as HandoffTargetProvider);
}

export function getAcpHandoffTargets(): AcpAgentProvider[] {
  return providerRegistry
    .handoffTargets()
    .filter((plugin) => plugin.manifest.capabilities.handoffAcp)
    .map((plugin) => plugin.manifest.id as AcpAgentProvider);
}

export function getAcpSourceHandoffTargets(): HandoffTargetProvider[] {
  return providerRegistry
    .handoffTargets()
    .filter(
      (plugin) =>
        plugin.manifest.capabilities.handoffAcp ||
        Boolean(plugin.manifest.capabilities.handoffCustomChannel)
    )
    .map((plugin) => plugin.manifest.id as HandoffTargetProvider);
}

export function isHandoffSourceProvider(provider: string): boolean {
  const caps = providerRegistry.get(provider)?.manifest.capabilities;
  return Boolean(caps?.handoffCli || caps?.handoffAcp || caps?.handoffCustomChannel);
}

export function isAcpHandoffTarget(provider: HandoffTargetProvider): provider is AcpAgentProvider {
  return Boolean(providerRegistry.get(provider)?.manifest.capabilities.handoffAcp);
}

export function resolveDeliveryChannelForSource(
  source: HandoffSource,
  target: HandoffTargetProvider
): HandoffDeliveryChannel {
  const caps = providerRegistry.get(target)?.manifest.capabilities;
  if (caps?.handoffCustomChannel) {
    return caps.handoffCustomChannel as HandoffDeliveryChannel;
  }
  if (source.kind === "acp") {
    return isAcpHandoffTarget(target) ? "acp" : "clipboard";
  }

  return caps?.handoffCli ? "cli" : "clipboard";
}
