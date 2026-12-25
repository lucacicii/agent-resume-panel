import * as vscode from "vscode";
import { t } from "../i18n";
import { expandHome } from "../history/pathUtils";
import { agentIconPath } from "../icons/agentIcons";
import { getAcpAgentOptions, getDefaultAcpAgentLaunch } from "./agentRegistry";
import { AcpAgentLaunchConfig, AcpAgentProvider } from "./types";

export function panelHomeFromConfig(): string {
  return expandHome(vscode.workspace.getConfiguration("agentResume").get<string>("panelHome", "~/.agent-resume-panel"));
}

export function loadAcpAgentLaunch(provider: AcpAgentProvider): AcpAgentLaunchConfig {
  const config = vscode.workspace.getConfiguration("agentResume");
  const defaults = getDefaultAcpAgentLaunch(provider);
  const command = config.get<string>(`acp.agents.${provider}.command`, defaults?.command ?? "");
  if (!command) {
    throw new Error(`No ACP launch command configured for provider "${provider}".`);
  }
  const args = config.get<string[]>(`acp.agents.${provider}.args`, defaults?.args ?? []);
  const envEntries = config.get<Record<string, string>>(`acp.agents.${provider}.env`, {});
  const env = { ...defaults?.env, ...envEntries };
  return {
    command,
    args: [...args],
    env: Object.keys(env).length ? env : undefined
  };
}

export type AcpChatLocationSetting = "webviewTab" | "editorPanel";

/** Where new ACP chats open, from `agentResume.acpChatLocation`. */
export function acpChatLocationSetting(): AcpChatLocationSetting {
  const raw = vscode.workspace.getConfiguration("agentResume").get<string>("acpChatLocation", "webviewTab");
  return raw === "editorPanel" ? "editorPanel" : "webviewTab";
}

export function autoApprovePermissions(): boolean {
  return vscode.workspace.getConfiguration("agentResume").get<string>("acp.autoApprovePermissions", "ask") === "allowAll";
}

export function acpHerdrHostMode(): "auto" | "off" {
  const raw = vscode.workspace.getConfiguration("agentResume").get<string>("acp.herdrHost", "auto");
  return raw === "off" ? "off" : "auto";
}

function stripCodiconPrefix(label: string): string {
  return label.replace(/^\$\([^)]+\)\s*/, "");
}

function buildAcpAgentOptions(extensionUri?: vscode.Uri): Array<
  vscode.QuickPickItem & {
    provider: AcpAgentProvider;
  }
> {
  return getAcpAgentOptions().map((option) => ({
    provider: option.provider,
    label: stripCodiconPrefix(option.labelKey ? t(option.labelKey) : option.label),
    description: option.descriptionKey ? t(option.descriptionKey) : option.description,
    iconPath: agentIconPath(extensionUri, option.provider)
  }));
}

export async function pickAcpAgentProvider(extensionUri?: vscode.Uri): Promise<AcpAgentProvider | undefined> {
  const picked = await vscode.window.showQuickPick(buildAcpAgentOptions(extensionUri), {
    title: t("quickpick.acpAgentTitle"),
    placeHolder: t("quickpick.acpAgentPlaceHolder")
  });
  return picked?.provider;
}
