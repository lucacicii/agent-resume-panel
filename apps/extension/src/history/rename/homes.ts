import * as vscode from "vscode";
import {
  defaultAlmaHome,
  defaultCursorIdeUserDataHome,
  resolveGrokHome
} from "@agent-resume/core/extension";
import { expandHome } from "../pathUtils";
import { RenameHomes } from "./index";

export function loadRenameHomes(): RenameHomes {
  const config = vscode.workspace.getConfiguration("agentResume");
  const configuredCursorIdeUserDataHome = config.get<string>("cursorIdeUserDataHome", "").trim();
  const configuredAlmaHome = config.get<string>("almaHome", "").trim();
  return {
    panelHome: expandHome(config.get<string>("panelHome", "~/.agent-resume-panel")),
    codexHome: expandHome(config.get<string>("codexHome", "~/.codex")),
    claudeHome: expandHome(config.get<string>("claudeHome", "~/.claude")),
    antigravityHome: expandHome(config.get<string>("antigravityHome", "~/.gemini")),
    grokHome: resolveGrokHome(config.get<string>("grokHome", "~/.grok")),
    opencodeHome: expandHome(config.get<string>("opencodeHome", "~/.local/share/opencode")),
    piHome: expandHome(config.get<string>("piHome", "~/.pi/agent")),
    primeHome: expandHome(config.get<string>("primeHome", "~/.prime/agent")),
    ompHome: expandHome(config.get<string>("ompHome", "~/.omp/agent")),
    cursorHome: expandHome(config.get<string>("cursorHome", "~/.cursor")),
    cursorIdeUserDataHome: configuredCursorIdeUserDataHome
      ? expandHome(configuredCursorIdeUserDataHome)
      : defaultCursorIdeUserDataHome(),
    almaHome: configuredAlmaHome ? expandHome(configuredAlmaHome) : defaultAlmaHome()
  };
}
