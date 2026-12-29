import * as path from "node:path";
import type { AgentPluginHooks, AgentPluginManifest } from "../../providers/types";

export const manifest: AgentPluginManifest = {
  apiVersion: 1,
  version: "1.0.0",
  id: "opencode",
  label: "OpenCode",
  newSessionActionId: "newOpenCodeSession",
  newSessionLabelKey: "menu.project.newOpenCodeSession",
  handoffLabelKey: "menu.handoff.targetOpenCode",
  editorNewSessionLabelKey: "settings.enum.editorNewSessionProviderOpencode",
  quickpickLabelKey: "quickpick.newSessionOpenCodeLabel",
  quickpickDescriptionKey: "quickpick.newSessionOpenCodeDescription",
  icon: { kind: "themed", file: "opencode.svg", codicon: "terminal" },
  aliases: [{ match: "includes", token: "opencode" }],
  home: { settingKey: "opencodeHome", defaultPath: "~/.local/share/opencode", labelKey: "settings.fieldOpencodeHomeLabel", descriptionKey: "settings.fieldOpencodeHomeDescription" },
  settings: [
    { key: "showArchivedOpenCode", kind: "showArchived", defaultValue: false, labelKey: "settings.fieldShowArchivedOpenCodeLabel", descriptionKey: "settings.fieldShowArchivedOpenCodeDescription" },
    { key: "showSubagentOpenCode", kind: "showSubagent", defaultValue: false, labelKey: "settings.fieldShowSubagentOpenCodeLabel", descriptionKey: "settings.fieldShowSubagentOpenCodeDescription" }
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
    resumeTemplate: "opencode --session {id}",
    newSessionTemplate: "opencode {cwd}",
    handoffTemplate: "opencode run {prompt}"
  },
  acp: {
    launch: { command: "npx", args: ["-y", "opencode-ai@latest", "acp"] },
    description: "ACP via opencode acp",
    supportsHandoff: true,
    extraPathDirs: ["{homeDir}/.opencode/bin"],
    labelKey: "quickpick.acpAgentOpenCodeLabel",
    descriptionKey: "quickpick.acpAgentOpenCodeDescription",
    settingsTitleKey: "settings.groupAcpOpenCodeTitle",
    settingsCommandDescriptionKey: "settings.fieldAcpOpenCodeLaunchCommandDescription",
    settingsArgsDescriptionKey: "settings.fieldAcpOpenCodeLaunchArgsDescription"
  },
  mcp: {
    label: "OpenCode",
    order: 5,
    format: "json-opencode",
    configPath: "{homeDir}/.config/opencode/opencode.json",
    detectPaths: ["{homeDir}/.config/opencode", "{homeDir}/.local/share/opencode"]
  },
  hook: {
    label: "OpenCode",
    order: 5,
    format: "opencode-plugin",
    event: "chat.message",
    configPath: "{xdgConfigHome}/opencode/plugins/agent-resume-recall.js",
    detectPaths: ["{xdgConfigHome}/opencode/plugins/agent-resume-recall.js", "{xdgConfigHome}/opencode", "{homeDir}/.local/share/opencode"]
  }
};

export const hooks: AgentPluginHooks = {
  mcp: {
    resolvePaths: ({ homeDir, xdgConfigHome }) => {
      const xdg = xdgConfigHome || process.env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
      const configDir = path.join(xdg, "opencode");
      return {
        configPath: path.join(configDir, "opencode.json"),
        detectPaths: [configDir, path.join(homeDir, ".local", "share", "opencode")]
      };
    }
  },
  hook: {
    resolvePaths: ({ homeDir, xdgConfigHome }) => {
      const xdg = xdgConfigHome || process.env.XDG_CONFIG_HOME || path.join(homeDir, ".config");
      const configDir = path.join(xdg, "opencode");
      const configPath = path.join(configDir, "plugins", "agent-resume-recall.js");
      return {
        configPath,
        detectPaths: [configPath, configDir, path.join(homeDir, ".local", "share", "opencode")]
      };
    }
  }
};
