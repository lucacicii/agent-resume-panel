import { providerRegistry } from "@agent-resume/core/extension";
import { AgentProvider, AgentSession } from "../history";

/** Resume runs in the assigned project (user-move aware); providers restore by session id. */
export function buildResumeCommand(session: AgentSession): string {
  return providerRegistry.buildResumeCommand(session);
}

export function buildNewSessionCommand(provider: AgentProvider, projectPath: string): string {
  return providerRegistry.buildNewSessionCommand(provider, projectPath);
}
