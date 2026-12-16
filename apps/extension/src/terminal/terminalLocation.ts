import * as vscode from "vscode";

/** Where VS Code integrated terminals open, from `agentResume.terminalLocation`. */
export function terminalLocation(): vscode.TerminalOptions["location"] {
  return terminalLocationSetting() === "panel"
    ? vscode.TerminalLocation.Panel
    : { viewColumn: vscode.ViewColumn.Beside };
}

/** The raw `agentResume.terminalLocation` value, for APIs that take the setting string. */
export function terminalLocationSetting(): "panel" | "editorBeside" {
  const config = vscode.workspace.getConfiguration("agentResume");
  return config.get<string>("terminalLocation", "editorBeside") === "panel" ? "panel" : "editorBeside";
}

export type ResumeTerminalSetting = "vscode" | "ghostty";

/** Which terminal runs the default resume action, from `agentResume.resumeTerminal`. */
export function resumeTerminalSetting(): ResumeTerminalSetting {
  const config = vscode.workspace.getConfiguration("agentResume");
  return config.get<string>("resumeTerminal", "vscode") === "ghostty" ? "ghostty" : "vscode";
}
