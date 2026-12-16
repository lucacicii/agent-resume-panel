import { providerRegistry } from "@agent-resume/core/extension";
import { AgentProvider } from "../../history";

const MAX_INLINE_HANDOFF_CHARS = 6000;

function buildFileReferencePrompt(handoffFilePath: string): string {
  return `Read the session handoff file at ${handoffFilePath} and continue the work from the Next step section.`;
}

export function buildHandoffCliLaunchCommand(
  provider: AgentProvider,
  projectPath: string,
  composedMessage: string,
  handoffFilePath: string
): string {
  const useInline = composedMessage.length <= MAX_INLINE_HANDOFF_CHARS;
  const prompt = useInline ? composedMessage : buildFileReferencePrompt(handoffFilePath);

  return providerRegistry.buildHandoffCliCommand(provider, {
    projectPath,
    composedMessage,
    handoffFilePath,
    useInline,
    prompt
  });
}
