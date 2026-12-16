import type { AgentPluginHooks, AgentPluginManifest } from "../../providers/types";

export const manifest: AgentPluginManifest = {
  apiVersion: 1,
  version: "1.0.0",
  id: "chat",
  label: "ACP Chat",
  icon: { kind: "color", file: "codex.svg", codicon: "comment" },
  capabilities: {
    sync: false,
    resume: false,
    newSession: false,
    preview: true,
    rename: true,
    handoffCli: false,
    handoffAcp: false
  },
  turnSchema: { format: "chat" }
};

export const hooks: AgentPluginHooks = {};
