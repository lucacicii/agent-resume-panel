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
  id: "prime",
  label: "Prime Agent",
  newSessionActionId: "newPrimeSession",
  newSessionLabelKey: "menu.project.newPrimeSession",
  handoffLabelKey: "menu.handoff.targetPrime",
  editorNewSessionLabelKey: "settings.enum.editorNewSessionProviderPrime",
  quickpickLabelKey: "quickpick.newSessionPrimeLabel",
  quickpickDescriptionKey: "quickpick.newSessionPrimeDescription",
  icon: { kind: "themed", file: "prime.svg", codicon: "sparkle" },
  aliases: [{ match: "includes", token: "prime" }],
  home: { settingKey: "primeHome", defaultPath: "~/.prime/agent", labelKey: "settings.fieldPrimeHomeLabel", descriptionKey: "settings.fieldPrimeHomeDescription" },
  settings: [{ key: "showSubagentPrime", kind: "showSubagent", defaultValue: false, labelKey: "settings.fieldShowSubagentPrimeLabel", descriptionKey: "settings.fieldShowSubagentPrimeDescription" }],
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
    resumeTemplate: "prime-agent --resume {id}",
    newSessionTemplate: "prime-agent"
  },
  turnSchema: { format: "pi" },
  acp: {
    launch: { command: "prime-agent", args: ["--mode", "acp"] },
    description: "ACP via prime-agent",
    supportsHandoff: true,
    labelKey: "quickpick.acpAgentPrimeLabel",
    descriptionKey: "quickpick.acpAgentPrimeDescription",
    settingsTitleKey: "settings.groupAcpPrimeTitle",
    settingsCommandDescriptionKey: "settings.fieldAcpPrimeLaunchCommandDescription",
    settingsArgsDescriptionKey: "settings.fieldAcpPrimeLaunchArgsDescription"
  },
  mcp: {
    label: "Prime Agent",
    order: 8,
    format: "json-mcpServers",
    configPath: "{homeDir}/.prime/agent/settings.json",
    detectPaths: ["{homeDir}/.prime/agent"]
  }
};

export const hooks: AgentPluginHooks = {
  cli: {
    buildHandoffCommand: ({ useInline, prompt, handoffFilePath }) =>
      useInline
        ? `prime-agent ${shellQuote(prompt)}`
        : `prime-agent @${shellQuotePathForAtRef(handoffFilePath)}`
  },
  acp: {
    prepareLaunch: ({ args, env, projectPath }) => {
      if (!projectPath) {
        throw new Error("Prime Agent ACP requires a project working directory.");
      }
      const cwd = path.resolve(projectPath);
      const nextArgs = args.some((arg) => arg === "--cwd" || arg.startsWith("--cwd="))
        ? [...args]
        : [...args, "--cwd", cwd];
      return { args: nextArgs, env: { ...env } };
    }
  },
  mcp: {
    resolvePaths: ({ homeDir }) => {
      const dir = path.join(homeDir, ".prime", "agent");
      return { configPath: path.join(dir, "settings.json"), detectPaths: [dir] };
    }
  }
};
