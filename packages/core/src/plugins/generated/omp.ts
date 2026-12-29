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
  id: "omp",
  label: "OMP",
  newSessionActionId: "newOmpSession",
  newSessionLabelKey: "menu.project.newOmpSession",
  handoffLabelKey: "menu.handoff.targetOmp",
  editorNewSessionLabelKey: "settings.enum.editorNewSessionProviderOmp",
  quickpickLabelKey: "quickpick.newSessionOmpLabel",
  quickpickDescriptionKey: "quickpick.newSessionOmpDescription",
  runningSessionSubdir: "terminal-sessions",
  icon: { kind: "color", file: "omp.svg", codicon: "symbol-method" },
  aliases: [{ match: "word", token: "omp" }],
  home: { settingKey: "ompHome", defaultPath: "~/.omp/agent", labelKey: "settings.fieldOmpHomeLabel", descriptionKey: "settings.fieldOmpHomeDescription" },
  settings: [{ key: "showSubagentOmp", kind: "showSubagent", defaultValue: false, labelKey: "settings.fieldShowSubagentOmpLabel", descriptionKey: "settings.fieldShowSubagentOmpDescription" }],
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
    resumeTemplate: "omp -r {id}",
    newSessionTemplate: "omp"
  },
  turnSchema: { format: "pi" },
  acp: {
    launch: { command: "omp", args: ["acp"] },
    description: "ACP via omp acp",
    supportsHandoff: true,
    labelKey: "quickpick.acpAgentOmpLabel",
    descriptionKey: "quickpick.acpAgentOmpDescription",
    settingsTitleKey: "settings.groupAcpOmpTitle",
    settingsCommandDescriptionKey: "settings.fieldAcpOmpLaunchCommandDescription",
    settingsArgsDescriptionKey: "settings.fieldAcpOmpLaunchArgsDescription"
  },
  mcp: {
    label: "OMP",
    order: 9,
    format: "json-mcpServers",
    configPath: "{homeDir}/.omp/agent/mcp.json",
    detectPaths: ["{homeDir}/.omp/agent"]
  },
  hook: {
    label: "OMP",
    order: 9,
    format: "pi-extension",
    event: "before_agent_start",
    configPath: "{homeDir}/.omp/agent/extensions/agent-resume-recall.ts",
    detectPaths: ["{homeDir}/.omp/agent/extensions/agent-resume-recall.ts", "{homeDir}/.omp/agent"]
  }
};

export const hooks: AgentPluginHooks = {
  cli: {
    buildHandoffCommand: ({ useInline, prompt, handoffFilePath }) =>
      useInline ? `omp ${shellQuote(prompt)}` : `omp @${shellQuotePathForAtRef(handoffFilePath)}`
  },
  mcp: {
    resolvePaths: ({ homeDir }) => {
      const dir = path.join(homeDir, ".omp", "agent");
      return { configPath: path.join(dir, "mcp.json"), detectPaths: [dir] };
    }
  }
};
