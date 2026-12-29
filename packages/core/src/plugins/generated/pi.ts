import * as path from "node:path";
import {
  shellQuote,
  shellQuotePathForAtRef,
  type AgentPluginHooks,
  type AgentPluginManifest
} from "../../providers/types";

export const manifest: AgentPluginManifest = {
  apiVersion: 1,
  version: "1.0.0",
  id: "pi",
  label: "Pi",
  newSessionActionId: "newPiSession",
  newSessionLabelKey: "menu.project.newPiSession",
  handoffLabelKey: "menu.handoff.targetPi",
  editorNewSessionLabelKey: "settings.enum.editorNewSessionProviderPi",
  quickpickLabelKey: "quickpick.newSessionPiLabel",
  quickpickDescriptionKey: "quickpick.newSessionPiDescription",
  icon: { kind: "color", file: "pi.svg", codicon: "symbol-method" },
  aliases: [{ match: "word", token: "pi" }],
  home: { settingKey: "piHome", defaultPath: "~/.pi/agent", labelKey: "settings.fieldPiHomeLabel", descriptionKey: "settings.fieldPiHomeDescription" },
  settings: [{ key: "showSubagentPi", kind: "showSubagent", defaultValue: false, labelKey: "settings.fieldShowSubagentPiLabel", descriptionKey: "settings.fieldShowSubagentPiDescription" }],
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
    resumeTemplate: "pi --session {id}",
    newSessionTemplate: "pi"
  },
  turnSchema: { format: "pi" },
  acp: {
    launch: { command: "npx", args: ["-y", "pi-acp"] },
    description: "ACP via pi-acp",
    supportsHandoff: true,
    clientCapabilitiesMeta: { "terminal-auth": true },
    labelKey: "quickpick.acpAgentPiLabel",
    descriptionKey: "quickpick.acpAgentPiDescription",
    settingsTitleKey: "settings.groupAcpPiTitle",
    settingsCommandDescriptionKey: "settings.fieldAcpPiLaunchCommandDescription",
    settingsArgsDescriptionKey: "settings.fieldAcpPiLaunchArgsDescription"
  },
  mcp: {
    label: "Pi",
    order: 7,
    format: "json-mcpServers",
    configPath: "{homeDir}/.pi/agent/mcp.json",
    detectPaths: ["{homeDir}/.pi/agent"]
  },
  hook: {
    label: "Pi",
    order: 7,
    format: "pi-extension",
    event: "before_agent_start",
    configPath: "{homeDir}/.pi/agent/extensions/agent-resume-recall.ts",
    detectPaths: ["{homeDir}/.pi/agent/extensions/agent-resume-recall.ts", "{homeDir}/.pi/agent"]
  }
};

export const hooks: AgentPluginHooks = {
  cli: {
    buildHandoffCommand: ({ useInline, prompt, handoffFilePath }) =>
      useInline ? `pi ${shellQuote(prompt)}` : `pi @${shellQuotePathForAtRef(handoffFilePath)}`
  },
  acp: {
    prepareLaunch: ({ args, env, resolveExecutable }) => {
      const nextEnv: NodeJS.ProcessEnv = { ...env };
      if (!nextEnv.PI_ACP_PI_COMMAND) {
        const piExecutable = resolveExecutable("pi", nextEnv.PATH || "");
        if (piExecutable) {
          nextEnv.PI_ACP_PI_COMMAND = piExecutable;
        }
      }
      return { args: [...args], env: nextEnv };
    }
  },
  mcp: {
    resolvePaths: ({ homeDir }) => {
      const dir = path.join(homeDir, ".pi", "agent");
      return { configPath: path.join(dir, "mcp.json"), detectPaths: [dir] };
    }
  }
};
