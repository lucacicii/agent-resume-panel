import * as vscode from "vscode";
import { providerRegistry, resolvePluginSettings } from "@agent-resume/core/extension";
import { expandHome } from "../pathUtils";
import { RenameHomes } from "./index";

export function loadRenameHomes(): RenameHomes {
  const config = vscode.workspace.getConfiguration("agentResume");
  const settings = resolvePluginSettings(providerRegistry, (key) => config.get(key));
  return {
    panelHome: expandHome(config.get<string>("panelHome", "~/.agent-resume-panel")),
    homes: settings.homes
  };
}
