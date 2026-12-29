import * as path from "node:path";
import { expandHome } from "../../pathUtils";
import { defaultAlmaHome } from "../../transcript/homes";
import { shellQuote, type AgentPluginHooks, type AgentPluginManifest } from "../../providers/types";

export const manifest: AgentPluginManifest = {
  apiVersion: 1,
  version: "1.0.0",
  id: "alma",
  label: "Alma",
  newSessionActionId: "newAlmaSession",
  newSessionLabelKey: "menu.project.newAlmaSession",
  handoffLabelKey: "menu.handoff.targetAlma",
  handoffChannelLabelKey: "menu.handoff.channelAlma",
  editorNewSessionLabelKey: "settings.enum.editorNewSessionProviderAlma",
  quickpickLabelKey: "quickpick.newSessionAlmaLabel",
  quickpickDescriptionKey: "quickpick.newSessionAlmaDescription",
  icon: { kind: "png", file: "alma.png", codicon: "comment-discussion" },
  home: { settingKey: "almaHome", defaultPath: "~/.config/alma", settingDefault: "", labelKey: "settings.fieldAlmaHomeLabel", descriptionKey: "settings.fieldAlmaHomeDescription" },
  settings: [
    { key: "showIncognitoAlma", kind: "custom", defaultValue: false, labelKey: "settings.fieldShowIncognitoAlmaLabel", descriptionKey: "settings.fieldShowIncognitoAlmaDescription" },
    { key: "showSubagentAlma", kind: "showSubagent", defaultValue: false, labelKey: "settings.fieldShowSubagentAlmaLabel", descriptionKey: "settings.fieldShowSubagentAlmaDescription" },
    { key: "showTempWorkspaceAlma", kind: "custom", defaultValue: false, labelKey: "settings.fieldShowTempWorkspaceAlmaLabel", descriptionKey: "settings.fieldShowTempWorkspaceAlmaDescription" }
  ],
  capabilities: {
    sync: true,
    resume: true,
    newSession: true,
    preview: true,
    rename: true,
    handoffCli: false,
    handoffAcp: false,
    handoffCustomChannel: "alma"
  },
  mcp: {
    label: "Alma",
    order: 10,
    format: "json-mcpServers",
    configPath: "{homeDir}/.config/alma/mcp.json",
    detectPaths: ["{homeDir}/.config/alma"]
  },
  hook: {
    label: "Alma",
    order: 10,
    format: "json-alma-hooks",
    event: "chat.message.willSend",
    configPath: "{homeDir}/.config/alma/hooks.json",
    detectPaths: ["{homeDir}/.config/alma/hooks.json", "{homeDir}/.config/alma"]
  }
};

export const hooks: AgentPluginHooks = {
  resolveHome: (configured) => {
    const trimmed = configured?.trim();
    return trimmed ? expandHome(trimmed) : defaultAlmaHome();
  },
  cli: {
    buildResumeCommand: ({ id }) =>
      `curl -s -X POST http://localhost:23001/api/refs/open -H 'Content-Type: application/json' -d ${shellQuote(
        JSON.stringify({ uri: `alma://thread/${id}` })
      )}`
  },
  mcp: {
    resolvePaths: ({ homeDir }) => ({
      configPath: path.join(homeDir, ".config", "alma", "mcp.json"),
      detectPaths: [path.join(homeDir, ".config", "alma")]
    })
  }
};
