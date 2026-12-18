import type { AgentPluginHooks, AgentPluginManifest } from "../../providers/types";

export const manifest: AgentPluginManifest = {
  apiVersion: 1,
  version: "1.0.0",
  id: "cursor",
  label: "Cursor CLI",
  quickpickDescription: "Start a Cursor agent session in the selected workspace",
  preserveStaleSync: true,
  icon: { kind: "themed", file: "cursor.svg", codicon: "window" },
  aliases: [{ match: "includes", token: "cursor" }],
  home: { settingKey: "cursorHome", defaultPath: "~/.cursor", label: "Cursor CLI home", description: "Cursor CLI data directory containing chats and agent transcripts." },
  capabilities: {
    sync: true,
    resume: true,
    newSession: true,
    preview: true,
    rename: false,
    handoffCli: false,
    handoffAcp: false
  },
  cli: {
    resumeTemplate: "cursor-agent --workspace {cwd} --resume {id}",
    newSessionTemplate: "cursor-agent --workspace {cwd}"
  },
  turnSchema: { format: "cursor" },
  mcp: {
    label: "Cursor",
    order: 4,
    format: "json-mcpServers",
    configPath: "{homeDir}/.cursor/mcp.json",
    detectPaths: ["{homeDir}/.cursor"]
  }
};

export const hooks: AgentPluginHooks = {};
