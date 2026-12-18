import { providerRegistry } from "@agent-resume/core/extension";
import { HandoffDeliveryChannel } from "../types";
import { acpHandoffDeliverer } from "./acpDeliverer";
import { almaHandoffDeliverer } from "./almaDeliverer";
import { cliHandoffDeliverer } from "./cliDeliverer";
import { clipboardHandoffDeliverer } from "./clipboardDeliverer";
import { HandoffDeliverer, HandoffDelivererDeps } from "./types";

const DELIVERERS: HandoffDeliverer[] = [
  acpHandoffDeliverer,
  almaHandoffDeliverer,
  cliHandoffDeliverer,
  clipboardHandoffDeliverer
];

function customChannelDeliverer(channel: HandoffDeliveryChannel): HandoffDeliverer | undefined {
  const plugin = providerRegistry.all().find((candidate) => {
    return (
      candidate.manifest.capabilities.handoffCustomChannel === channel &&
      typeof candidate.hooks.handoff?.deliver === "function"
    );
  });
  const hook = plugin?.hooks.handoff;
  if (!plugin || !hook?.deliver) {
    return undefined;
  }
  const pluginId = plugin.manifest.id;
  return {
    channel,
    canDeliver(input) {
      return input.targetProvider === pluginId && (hook.canDeliver?.({
        targetProvider: input.targetProvider,
        projectPath: input.projectPath,
        composedMessage: input.composedMessage,
        handoffFilePath: input.handoffFilePath,
        sourceKind: input.source.kind,
        sourceProvider:
          input.source.kind === "cli"
            ? input.source.session.provider
            : input.source.record.provider,
        sessionId: input.source.kind === "cli" ? input.source.session.id : input.source.record.id,
        title: input.source.kind === "cli" ? input.source.session.title : input.source.record.title
      }) ?? true);
    },
    async deliver(input, deps: HandoffDelivererDeps) {
      const sourceProvider =
        input.source.kind === "cli" ? input.source.session.provider : input.source.record.provider;
      const sessionId = input.source.kind === "cli" ? input.source.session.id : input.source.record.id;
      const title = input.source.kind === "cli" ? input.source.session.title : input.source.record.title;
      const result = await hook.deliver({
        targetProvider: input.targetProvider,
        projectPath: input.projectPath,
        composedMessage: input.composedMessage,
        handoffFilePath: input.handoffFilePath,
        panelHome: deps.panelHome,
        sourceKind: input.source.kind,
        sourceProvider,
        sessionId,
        title
      });
      return {
        channel,
        ...(result?.detail ? { detail: result.detail } : {})
      };
    }
  };
}

export function getHandoffDeliverer(channel: HandoffDeliveryChannel): HandoffDeliverer | undefined {
  return (
    DELIVERERS.find((deliverer) => deliverer.channel === channel) ?? customChannelDeliverer(channel)
  );
}