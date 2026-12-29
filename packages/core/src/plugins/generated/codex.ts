import type { AgentPluginHooks, AgentPluginManifest } from "../../providers/types";

export const manifest: AgentPluginManifest = {
  apiVersion: 1,
  version: "1.0.0",
  id: "codex",
  label: "Codex",
  newSessionActionId: "newCodexSession",
  newSessionLabelKey: "menu.project.newCodexSession",
  handoffLabelKey: "menu.handoff.targetCodex",
  editorNewSessionLabelKey: "settings.enum.editorNewSessionProviderCodex",
  quickpickLabelKey: "quickpick.newSessionCodexLabel",
  quickpickDescriptionKey: "quickpick.newSessionCodexDescription",
  defaultNewSession: true,
  icon: { kind: "color", file: "codex.svg", codicon: "hubot" },
  aliases: [{ match: "includes", token: "codex" }],
  home: { settingKey: "codexHome", defaultPath: "~/.codex", labelKey: "settings.fieldCodexHomeLabel", descriptionKey: "settings.fieldCodexHomeDescription" },
  settings: [
    { key: "showArchivedCodex", kind: "showArchived", defaultValue: false, labelKey: "settings.fieldShowArchivedCodexLabel", descriptionKey: "settings.fieldShowArchivedCodexDescription" },
    { key: "showSubagentCodex", kind: "showSubagent", defaultValue: false, labelKey: "settings.fieldShowSubagentCodexLabel", descriptionKey: "settings.fieldShowSubagentCodexDescription" }
  ],
  capabilities: {
    sync: true,
    resume: true,
    newSession: true,
    preview: true,
    rename: true,
    handoffCli: true,
    handoffAcp: true
  },
  cli: {
    resumeTemplate: "codex resume --cd {cwd} {id}",
    newSessionTemplate: "codex --cd {cwd}",
    handoffTemplate: "codex --cd {cwd} {prompt}",
    resumeCommandStyle: "subcommand"
  },
  turnSchema: { format: "codex" },
  acp: {
    launch: { command: "npx", args: ["-y", "@agentclientprotocol/codex-acp@latest"] },
    description: "ACP via codex-acp",
    supportsHandoff: true,
    labelKey: "quickpick.acpAgentCodexLabel",
    descriptionKey: "quickpick.acpAgentCodexDescription",
    settingsTitleKey: "settings.groupAcpCodexTitle",
    settingsCommandDescriptionKey: "settings.fieldAcpCodexLaunchCommandDescription",
    settingsArgsDescriptionKey: "settings.fieldAcpCodexLaunchArgsDescription"
  },
  mcp: {
    label: "Codex CLI",
    order: 2,
    format: "toml-mcp_servers",
    configPath: "{homeDir}/.codex/config.toml",
    detectPaths: ["{homeDir}/.codex"]
  },
  hook: {
    label: "Codex CLI",
    order: 2,
    format: "json-claude-settings",
    event: "UserPromptSubmit",
    configPath: "{homeDir}/.codex/hooks.json",
    detectPaths: ["{homeDir}/.codex/hooks.json", "{homeDir}/.codex"]
  }
};

export const hooks: AgentPluginHooks = {};
