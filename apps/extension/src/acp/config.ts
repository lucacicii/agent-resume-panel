import * as path from "node:path";
import * as vscode from "vscode";
import { resolveProviderExtraPathDirs, resolveSpawnCommand } from "@agent-resume/acp-host";
import { t } from "../i18n";
import { expandHome } from "../history/pathUtils";
import { agentIconPath } from "../icons/agentIcons";
import { getAcpAgentOptions, getDefaultAcpAgentLaunch } from "./agentRegistry";
import { AcpAgentLaunchConfig, AcpAgentProvider } from "./types";

export function panelHomeFromConfig(): string {
  return expandHome(vscode.workspace.getConfiguration("agentResume").get<string>("panelHome", "~/.agent-resume-panel"));
}

const OMP_DISPATCH_ONLY_ARGS = ["--tools=", "--only-mcp=agent-resume-panel"];

export function loadAcpAgentLaunch(
  provider: AcpAgentProvider,
  options?: { dispatchOnly?: boolean }
): AcpAgentLaunchConfig {
  const config = vscode.workspace.getConfiguration("agentResume");
  const defaults = getDefaultAcpAgentLaunch(provider);
  const command = config.get<string>(`acp.agents.${provider}.command`, defaults?.command ?? "");
  if (!command) {
    throw new Error(`No ACP launch command configured for provider "${provider}".`);
  }
  const args = [
    ...config.get<string[]>(`acp.agents.${provider}.args`, defaults?.args ?? [])
  ];
  if (options?.dispatchOnly && provider === "omp") {
    args.push(...OMP_DISPATCH_ONLY_ARGS);
  }
  const envEntries = config.get<Record<string, string>>(`acp.agents.${provider}.env`, {});
  const env = { ...defaults?.env, ...envEntries };
  return {
    command,
    args,
    env: Object.keys(env).length ? env : undefined
  };
}

export function assertAcpAgentCommandAvailable(
  provider: AcpAgentProvider,
  launch: AcpAgentLaunchConfig
): void {
  const spec = resolveSpawnCommand(
    launch.command,
    process.env,
    launch.env,
    resolveProviderExtraPathDirs(provider)
  );
  if (spec.resolved) {
    return;
  }
  const settingsKey = `agentResume.acp.agents.${provider}.command`;
  if (path.isAbsolute(launch.command) || launch.command.includes(path.sep) || launch.command.includes("/")) {
    throw new Error(`ACP command not found or not executable: ${launch.command}. Check ${settingsKey}.`);
  }
  throw new Error(
    `Command not found: ${launch.command}. Install the ${provider} CLI or configure ${settingsKey} with an absolute path.`
  );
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
