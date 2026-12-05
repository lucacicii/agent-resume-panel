import type { AcpAgentLaunchConfig, AcpAgentProvider } from "./types.js";

export const ACP_PROVIDERS: readonly AcpAgentProvider[] = [
  "codex",
  "claude",
  "agy",
  "grok",
  "opencode",
  "pi",
  "prime",
  "omp"
] as const;

export const PROVIDER_LABELS: Record<AcpAgentProvider, string> = {
  codex: "Codex",
  claude: "Claude",
  agy: "Antigravity",
  grok: "Grok Build",
  opencode: "OpenCode",
  pi: "Pi",
  prime: "Prime Agent",
  omp: "OMP"
};

export const DEFAULT_ACP_AGENT_LAUNCH: Record<AcpAgentProvider, AcpAgentLaunchConfig> = {
  codex: { command: "npx", args: ["-y", "@agentclientprotocol/codex-acp@latest"] },
  claude: { command: "npx", args: ["-y", "@agentclientprotocol/claude-agent-acp@latest"] },
  agy: { command: "agy", args: ["acp"] },
  grok: { command: "grok", args: ["agent", "stdio"] },
  opencode: { command: "npx", args: ["-y", "opencode-ai@latest", "acp"] },
  pi: { command: "npx", args: ["-y", "pi-acp"] },
  prime: { command: "prime-agent", args: ["--mode", "acp"] },
  omp: { command: "omp", args: ["acp"] }
};

export function isAcpAgentProvider(value: string): value is AcpAgentProvider {
  return (ACP_PROVIDERS as readonly string[]).includes(value);
}
