import { DEFAULT_ACP_AGENT_LAUNCH } from "@agent-resume/acp-host";
import type { AcpAgentProvider } from "./types";

export { DEFAULT_ACP_AGENT_LAUNCH };

export const ACP_AGENT_OPTIONS: Array<{
  label: string;
  description: string;
  provider: AcpAgentProvider;
}> = [
  { label: "$(hubot) Codex", description: "ACP via codex-acp", provider: "codex" },
  { label: "$(comment-discussion) Claude", description: "ACP via claude-agent-acp", provider: "claude" },
  { label: "$(sparkle) Antigravity", description: "ACP via agy acp", provider: "agy" },
  { label: "$(rocket) Grok Build", description: "ACP via Grok agent stdio", provider: "grok" },
  { label: "$(terminal) OpenCode", description: "ACP via opencode acp", provider: "opencode" },
  { label: "$(symbol-method) Pi", description: "ACP via pi-acp", provider: "pi" },
  { label: "$(sparkle) Prime Agent", description: "ACP via prime-agent", provider: "prime" },
  { label: "$(symbol-method) OMP", description: "ACP via omp acp", provider: "omp" }
];
