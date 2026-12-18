import { AcpAgentProvider } from "../acp/types";
import { HandoffTargetProvider } from "../handoff/types";

export const HANDOFF_SUBMENU_ID = "agentResume.handoffTo";

export function handoffCommandId(provider: HandoffTargetProvider | AcpAgentProvider): string {
  return `agentResume.handoffTo.${provider}`;
}

