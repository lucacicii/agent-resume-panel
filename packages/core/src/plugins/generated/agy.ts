import * as fs from "node:fs";
import * as path from "node:path";
import {
  extractAgyTurns,
  extractEarliestTurnTimestampMs,
  extractLastAssistantSnippet,
  loadAgyHistoryFallbackMap,
  resolveAgySessionLogFiles,
  turnsToBodyText
} from "../../search/extract";
import type { AgentPluginHooks, AgentPluginManifest } from "../../providers/types";

export const manifest: AgentPluginManifest = {
  apiVersion: 1,
  version: "1.0.0",
  id: "agy",
  label: "Antigravity",
  newSessionActionId: "newAgySession",
  newSessionLabelKey: "menu.project.newAgySession",
  handoffLabelKey: "menu.handoff.targetAgy",
  editorNewSessionLabelKey: "settings.enum.editorNewSessionProviderAgy",
  quickpickLabelKey: "quickpick.newSessionAgyLabel",
  quickpickDescriptionKey: "quickpick.newSessionAgyDescription",
  icon: { kind: "color", file: "agy.svg", codicon: "sparkle" },
  aliases: [
    { match: "word", token: "agy" },
    { match: "includes", token: "antigravity" }
  ],
  home: { settingKey: "antigravityHome", defaultPath: "~/.gemini", labelKey: "settings.fieldAntigravityHomeLabel", descriptionKey: "settings.fieldAntigravityHomeDescription" },
  capabilities: {
    sync: true,
    resume: true,
    newSession: true,
    preview: true,
    rename: true,
    handoffCli: true,
    handoffAcp: false
  },
  cli: {
    resumeTemplate: "agy --conversation {id}",
    newSessionTemplate: "agy",
    handoffTemplate: "agy --prompt-interactive {prompt}"
  },
  acp: {
    launch: { command: "agy", args: ["acp"] },
    description: "ACP via agy acp",
    supportsHandoff: false,
    labelKey: "quickpick.acpAgentAgyLabel",
    descriptionKey: "quickpick.acpAgentAgyDescription",
    settingsTitleKey: "settings.groupAcpAgyTitle",
    settingsCommandDescriptionKey: "settings.fieldAcpAgyLaunchCommandDescription",
    settingsArgsDescriptionKey: "settings.fieldAcpAgyLaunchArgsDescription"
  },
  mcp: {
    clientId: "antigravity",
    label: "Antigravity",
    order: 3,
    format: "json-mcpServers",
    configPath: "{homeDir}/.gemini/config/mcp_config.json",
    detectPaths: [
      "{homeDir}/.gemini/antigravity-cli",
      "{homeDir}/.gemini/antigravity",
      "{homeDir}/.gemini/config"
    ]
  },
  hook: {
    clientId: "antigravity",
    label: "Antigravity",
    order: 3,
    format: "json-agy-hooks",
    event: "PreInvocation",
    configPath: "{homeDir}/.gemini/config/hooks.json",
    detectPaths: [
      "{homeDir}/.gemini/config/hooks.json",
      "{homeDir}/.gemini/antigravity-cli",
      "{homeDir}/.gemini/antigravity",
      "{homeDir}/.gemini/config"
    ]
  }
};

export const hooks: AgentPluginHooks = {
  search: {
    loadTurns: async ({ sessionId, homePath, refs }) => {
      if (!homePath) {
        return [];
      }
      const resolved = await resolveAgySessionLogFiles(homePath, sessionId);
      const logFiles =
        resolved.length > 0
          ? resolved
          : (refs?.paths ?? []).filter((candidate) => path.basename(candidate) !== "history.jsonl");
      if (logFiles.length > 0) {
        const turns = await extractAgyTurns(logFiles);
        if (turns.length > 0) {
          return turns;
        }
      }
      const fallbackMap = await loadAgyHistoryFallbackMap(homePath);
      const rawFallback = fallbackMap.get(sessionId) ?? "";
      if (!rawFallback) {
        return [];
      }
      return rawFallback
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((text, idx) => ({ index: idx + 1, role: "user" as const, text }));
    },
    resolveFiles: ({ sessionId, homePath }) =>
      homePath ? resolveAgySessionLogFiles(homePath, sessionId) : [],
    extractFromFiles: async ({ files, maxBodyChars }) => {
      const turns = await extractAgyTurns(files);
      return {
        body: turnsToBodyText(turns, maxBodyChars),
        lastAssistantSnippet: extractLastAssistantSnippet(turns),
        turnCount: turns.length,
        createdAtMs: extractEarliestTurnTimestampMs(turns)
      };
    },
    fallbackBody: async ({ sessionId, homePath, maxBodyChars, cache }) => {
      if (!homePath) {
        return "";
      }
      const key = `agy-history:${homePath}`;
      let history = cache.get(key) as Map<string, string> | undefined;
      if (!history) {
        history = await loadAgyHistoryFallbackMap(homePath);
        cache.set(key, history);
      }
      return (history.get(sessionId) ?? "").slice(0, maxBodyChars);
    }
  },
  mcp: {
    resolvePaths: ({ homeDir }) => {
      const primary = path.join(homeDir, ".gemini", "config", "mcp_config.json");
      const legacy = path.join(homeDir, ".gemini", "antigravity", "mcp_config.json");
      const configPath = !fs.existsSync(primary) && fs.existsSync(legacy) ? legacy : primary;
      return {
        configPath,
        detectPaths: [
          path.join(homeDir, ".gemini", "antigravity-cli"),
          path.join(homeDir, ".gemini", "antigravity"),
          path.join(homeDir, ".gemini", "config")
        ]
      };
    }
  }
};
