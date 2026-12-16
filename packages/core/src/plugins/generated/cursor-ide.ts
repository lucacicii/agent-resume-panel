import { expandHome } from "../../pathUtils";
import { defaultCursorIdeUserDataHome } from "../../transcript/homes";
import type { AgentPluginHooks, AgentPluginManifest } from "../../providers/types";

export const manifest: AgentPluginManifest = {
  apiVersion: 1,
  version: "1.0.0",
  id: "cursor-ide",
  label: "Grok Build Desktop (Cursor)",
  icon: { kind: "themed", file: "cursor.svg", codicon: "window" },
  home: { settingKey: "cursorIdeUserDataHome", defaultPath: "~/.config/GrokBuild/User", settingDefault: "", label: "Grok Build Desktop (Cursor) user data home", description: "Grok Build Desktop / Cursor User directory containing composer headers (auto-detects GrokBuild/User then Cursor/User). IDE chat bodies are not imported." },
  settings: [
    { key: "showArchivedCursorIde", kind: "showArchived", defaultValue: false, label: "Show archived Grok Build Desktop (Cursor) chats", description: "Show archived Grok Build Desktop / Cursor composer headers." },
    { key: "showSubagentCursorIde", kind: "showSubagent", defaultValue: false, label: "Show Grok Build Desktop (Cursor) subagent chats", description: "Show Grok Build Desktop / Cursor subagent composer headers." }
  ],
  preserveStaleSync: true,
  capabilities: {
    sync: true,
    resume: false,
    newSession: false,
    preview: false,
    rename: false,
    handoffCli: false,
    handoffAcp: false
  },
  cli: {
    resumeUnsupportedMessage:
      "Grok Build Desktop (Cursor) chats cannot be resumed by command; open the project in Grok Build Desktop (Cursor) instead."
  }
};

export const hooks: AgentPluginHooks = {
  resolveHome: (configured) => {
    const trimmed = configured?.trim();
    return trimmed ? expandHome(trimmed) : defaultCursorIdeUserDataHome();
  }
};
