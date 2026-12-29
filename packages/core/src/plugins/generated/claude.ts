import { loadClaudeHistoryFallbackMap } from "../../search/extract";
import type { AgentPluginHooks, AgentPluginManifest } from "../../providers/types";

export const manifest: AgentPluginManifest = {
  apiVersion: 1,
  version: "1.0.0",
  id: "claude",
  label: "Claude",
  newSessionActionId: "newClaudeSession",
  newSessionLabelKey: "menu.project.newClaudeSession",
  handoffLabelKey: "menu.handoff.targetClaude",
  editorNewSessionLabelKey: "settings.enum.editorNewSessionProviderClaude",
  quickpickLabelKey: "quickpick.newSessionClaudeLabel",
  quickpickDescriptionKey: "quickpick.newSessionClaudeDescription",
  defaultAcp: true,
  icon: { kind: "color", file: "claude.svg", codicon: "comment-discussion" },
  aliases: [{ match: "includes", token: "claude" }],
  home: { settingKey: "claudeHome", defaultPath: "~/.claude", labelKey: "settings.fieldClaudeHomeLabel", descriptionKey: "settings.fieldClaudeHomeDescription" },
  settings: [{ key: "showSubagentClaude", kind: "showSubagent", defaultValue: false, labelKey: "settings.fieldShowSubagentClaudeLabel", descriptionKey: "settings.fieldShowSubagentClaudeDescription" }],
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
    resumeTemplate: "claude --resume {id}",
    newSessionTemplate: "claude",
    handoffTemplate: "claude {prompt}"
  },
  turnSchema: { format: "claude" },
  acp: {
    launch: { command: "npx", args: ["-y", "@agentclientprotocol/claude-agent-acp@latest"] },
    description: "ACP via claude-agent-acp",
    supportsHandoff: true,
    steeringPaths: ["_meta.steering.supported", "agentCapabilities._meta.claudeCode.promptQueueing"],
    labelKey: "quickpick.acpAgentClaudeLabel",
    descriptionKey: "quickpick.acpAgentClaudeDescription",
    settingsTitleKey: "settings.groupAcpClaudeTitle",
    settingsCommandDescriptionKey: "settings.fieldAcpClaudeLaunchCommandDescription",
    settingsArgsDescriptionKey: "settings.fieldAcpClaudeLaunchArgsDescription"
  },
  mcp: {
    label: "Claude Code",
    order: 1,
    format: "json-mcpServers",
    configPath: "{homeDir}/.claude.json",
    detectPaths: ["{homeDir}/.claude.json", "{homeDir}/.claude"]
  },
  hook: {
    label: "Claude Code",
    order: 1,
    format: "json-claude-settings",
    event: "UserPromptSubmit",
    configPath: "{homeDir}/.claude/settings.json",
    detectPaths: ["{homeDir}/.claude/settings.json", "{homeDir}/.claude", "{homeDir}/.claude.json"]
  }
};

export const hooks: AgentPluginHooks = {
  search: {
    fallbackBody: async ({ sessionId, homePath, maxBodyChars, cache }) => {
      if (!homePath) {
        return "";
      }
      const key = `claude-history:${homePath}`;
      let history = cache.get(key) as Map<string, string> | undefined;
      if (!history) {
        history = await loadClaudeHistoryFallbackMap(homePath);
        cache.set(key, history);
      }
      return (history.get(sessionId) ?? "").slice(0, maxBodyChars);
    }
  }
};
