import * as path from "node:path";
import { resolveGrokHome } from "../../transcript/homes";
import type { AgentPluginHooks, AgentPluginManifest } from "../../providers/types";

export const manifest: AgentPluginManifest = {
  apiVersion: 1,
  version: "1.0.0",
  id: "grok",
  label: "Grok Build",
  newSessionActionId: "newGrokSession",
  newSessionLabelKey: "menu.project.newGrokSession",
  handoffLabelKey: "menu.handoff.targetGrok",
  editorNewSessionLabelKey: "settings.enum.editorNewSessionProviderGrok",
  quickpickLabelKey: "quickpick.newSessionGrokLabel",
  quickpickDescriptionKey: "quickpick.newSessionGrokDescription",
  icon: { kind: "themed", file: "grok.svg", codicon: "rocket" },
  aliases: [{ match: "includes", token: "grok" }],
  home: { settingKey: "grokHome", defaultPath: "~/.grok", envVar: "GROK_HOME", labelKey: "settings.fieldGrokHomeLabel", descriptionKey: "settings.fieldGrokHomeDescription" },
  settings: [{ key: "showSubagentGrok", kind: "showSubagent", defaultValue: false, labelKey: "settings.fieldShowSubagentGrokLabel", descriptionKey: "settings.fieldShowSubagentGrokDescription" }],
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
    resumeTemplate: "grok --cwd {cwd} --resume {id}",
    newSessionTemplate: "grok --cwd {cwd}",
    handoffTemplate: "grok --cwd {cwd} {prompt}"
  },
  turnSchema: { format: "grok" },
  acp: {
    launch: { command: "grok", args: ["agent", "stdio"] },
    description: "ACP via Grok agent stdio",
    supportsHandoff: true,
    extraPathDirs: ["{homeDir}/.grok/bin", "{env:GROK_HOME}/bin"],
    labelKey: "quickpick.acpAgentGrokLabel",
    descriptionKey: "quickpick.acpAgentGrokDescription",
    settingsTitleKey: "settings.groupAcpGrokTitle",
    settingsDescriptionKey: "settings.groupAcpGrokDescription",
    settingsCommandDescriptionKey: "settings.fieldAcpGrokLaunchCommandDescription",
    settingsArgsDescriptionKey: "settings.fieldAcpGrokLaunchArgsDescription"
  },
  mcp: {
    label: "Grok Build",
    order: 6,
    format: "toml-mcp_servers",
    configPath: "{homeDir}/.grok/config.toml",
    detectPaths: ["{homeDir}/.grok"]
  },
  hook: {
    label: "Grok Build",
    order: 6,
    format: "json-claude-settings",
    event: "UserPromptSubmit",
    configPath: "{homeDir}/.grok/hooks/agent-resume-recall.json",
    detectPaths: ["{homeDir}/.grok/hooks/agent-resume-recall.json", "{homeDir}/.grok"]
  }
};

export const hooks: AgentPluginHooks = {
  resolveHome: (configured, env = process.env) => resolveGrokHome(configured, env),
  mcp: {
    resolvePaths: ({ homeDir }) => {
      const root = process.env.GROK_HOME?.trim() || path.join(homeDir, ".grok");
      return {
        configPath: path.join(root, "config.toml"),
        detectPaths: [root]
      };
    }
  },
  hook: {
    resolvePaths: ({ homeDir }) => {
      const root = process.env.GROK_HOME?.trim() || path.join(homeDir, ".grok");
      const configPath = path.join(root, "hooks", "agent-resume-recall.json");
      return {
        configPath,
        detectPaths: [configPath, root]
      };
    }
  }
};
