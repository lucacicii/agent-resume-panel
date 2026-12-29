import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { resolvePanelHome } from "@agent-resume/core/extension";
import { t } from "../i18n";
import { detectMcpClients, upsertMcpClientConfig } from "../mcp/configWriters";
import {
  installBundledMcpServer,
  resolveBundledMcpSource,
  resolveConfiguredPanelHome,
  resolveStableNodeCommand
} from "../mcp/configureMcpCommand";
import {
  type DetectedHookClient,
  detectHookClients,
  removeHookClientConfig,
  upsertHookClientConfig
} from "./hookConfigWriters";

const BUNDLED_HOOK_FILENAME = "agent-resume-hook.cjs";

function resolveBundledHookSource(extensionPath: string): string | undefined {
  const candidates = [
    path.join(extensionPath, "out", "hook.cjs"),
    path.resolve(extensionPath, "..", "..", "packages", "mcp", "dist", BUNDLED_HOOK_FILENAME),
    path.resolve(extensionPath, "..", "packages", "mcp", "dist", BUNDLED_HOOK_FILENAME)
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

export function getInstalledBundledHookPath(panelHome: string = resolvePanelHome()): string {
  return path.join(panelHome, "bin", BUNDLED_HOOK_FILENAME);
}

function writeRuntimeAtomically(target: string, content: Buffer): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tempPath = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content);
    if (process.platform !== "win32") {
      fs.chmodSync(tempPath, 0o755);
    }
    fs.renameSync(tempPath, target);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw error;
  }
}

/** Keeps the bundled recall hook runtime up to date after extension upgrades when already installed. */
export function syncBundledHookIfInstalled(context: vscode.ExtensionContext): void {
  const config = vscode.workspace.getConfiguration("agentResume");
  const { panelHome } = resolveConfiguredPanelHome(config);
  const target = getInstalledBundledHookPath(panelHome);
  if (!fs.existsSync(target)) {
    return;
  }
  const source = resolveBundledHookSource(context.extensionPath);
  if (!source) {
    return;
  }
  try {
    const sourceBytes = fs.readFileSync(source);
    const installedBytes = fs.readFileSync(target);
    if (sourceBytes.equals(installedBytes)) {
      return;
    }
    writeRuntimeAtomically(target, sourceBytes);
  } catch {
    // Non-fatal background sync
  }
}

export function installBundledHook(context: vscode.ExtensionContext, panelHome: string): string {
  const source = resolveBundledHookSource(context.extensionPath);
  if (!source) {
    throw new Error("Bundled recall hook runtime (out/hook.cjs) was not found in the extension.");
  }
  const target = getInstalledBundledHookPath(panelHome);
  writeRuntimeAtomically(target, fs.readFileSync(source));
  return target;
}

interface HookClientPickItem extends vscode.QuickPickItem {
  client: DetectedHookClient;
}

function describeHookClient(client: DetectedHookClient): string {
  if (client.registered) {
    return t("quickpick.recallHookStatusRegistered");
  }
  if (client.installed) {
    return t("quickpick.recallHookStatusDetected");
  }
  return t("quickpick.recallHookStatusNotDetected");
}

async function handleRegisterFlow(context: vscode.ExtensionContext, clients: DetectedHookClient[]): Promise<void> {
  const selectableClients = clients.filter((client) => !client.persisted);
  if (selectableClients.length === 0) {
    void vscode.window.showInformationMessage(t("notification.recallHookNoAvailableClients"));
    return;
  }
  const anyRegistered = selectableClients.some((c) => c.registered);
  const picks = await vscode.window.showQuickPick<HookClientPickItem>(
    selectableClients.map((client) => ({
      label: client.label,
      description: describeHookClient(client),
      detail: client.configPath,
      picked: anyRegistered ? client.registered : client.installed,
      client
    })),
    {
      canPickMany: true,
      title: t("quickpick.recallHookSelectClientsRegisterTitle"),
      placeHolder: t("quickpick.recallHookSelectClientsRegisterPlaceHolder")
    }
  );
  if (!picks || picks.length === 0) {
    return;
  }

  const config = vscode.workspace.getConfiguration("agentResume");
  const { panelHome, env } = resolveConfiguredPanelHome(config);
  let installedHookPath: string;
  try {
    installedHookPath = installBundledHook(context, panelHome);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    void vscode.window.showErrorMessage(t("error.recallHookConfigWriteFailed", msg));
    return;
  }
  const nodeCommand = await resolveStableNodeCommand();

  const hookRegistered: string[] = [];
  const mcpAutoRegistered: string[] = [];
  const hookFailed: string[] = [];
  const mcpFailed: string[] = [];
  for (const item of picks) {
    try {
      upsertHookClientConfig(item.client, {
        command: nodeCommand,
        args: [
          installedHookPath,
          ...(env ? ["--panel-home", panelHome] : []),
          "--hook-format",
          item.client.format,
          "--hook-event",
          item.client.event,
          "--hook-provider",
          item.client.providerId
        ]
      }, { panelHome });
      hookRegistered.push(item.client.label);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      hookFailed.push(`${item.client.label}: ${msg}`);
      continue;
    }

    const mcpClient = detectMcpClients().find(
      (client) => client.providerId === item.client.providerId
    );
    if (!mcpClient || mcpClient.registered || !resolveBundledMcpSource(context.extensionPath)) {
      continue;
    }
    try {
      const installedMcpPath = installBundledMcpServer(context, panelHome);
      upsertMcpClientConfig(mcpClient, {
        command: nodeCommand,
        args: [installedMcpPath],
        ...(env ? { env } : {})
      });
      mcpAutoRegistered.push(item.client.label);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      mcpFailed.push(`${item.client.label}: ${msg}`);
    }
  }

  if (hookRegistered.length > 0) {
    const message =
      mcpAutoRegistered.length > 0
        ? t(
            "notification.recallHookRegisteredClientsWithMcp",
            hookRegistered.join(", "),
            mcpAutoRegistered.join(", ")
          )
        : t("notification.recallHookRegisteredClients", hookRegistered.join(", "));
    void vscode.window.showInformationMessage(message);
  }
  if (hookFailed.length > 0) {
    void vscode.window.showErrorMessage(t("error.recallHookConfigWriteFailed", hookFailed.join("; ")));
  }
  if (mcpFailed.length > 0) {
    void vscode.window.showErrorMessage(t("error.mcpConfigWriteFailed", mcpFailed.join("; ")));
  }
}

async function handleUnregisterFlow(clients: DetectedHookClient[], panelHome: string): Promise<void> {
  const registeredClients = clients.filter((client) => client.registered);
  if (registeredClients.length === 0) {
    void vscode.window.showInformationMessage(t("notification.recallHookNoRegisteredClients"));
    return;
  }

  const picks = await vscode.window.showQuickPick<HookClientPickItem>(
    registeredClients.map((client) => ({
      label: client.label,
      description: t("quickpick.recallHookStatusRegistered"),
      detail: client.configPath,
      picked: true,
      client
    })),
    {
      canPickMany: true,
      title: t("quickpick.recallHookSelectClientsUnregisterTitle"),
      placeHolder: t("quickpick.recallHookSelectClientsUnregisterPlaceHolder")
    }
  );
  if (!picks || picks.length === 0) {
    return;
  }

  const removed: string[] = [];
  const failed: string[] = [];
  for (const item of picks) {
    try {
      if (removeHookClientConfig(item.client, { panelHome })) {
        removed.push(item.client.label);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      failed.push(`${item.client.label}: ${msg}`);
    }
  }

  const remainingClients = detectHookClients({ panelHome });
  const hasUnexaminedConfig = remainingClients.some((client) => client.configInvalid);
  if (!hasUnexaminedConfig && remainingClients.every((client) => !client.registered)) {
    const installed = getInstalledBundledHookPath(panelHome);
    try {
      if (fs.existsSync(installed)) {
        fs.rmSync(installed, { force: true });
      }
    } catch {
      // ignore cleanup failure
    }
  }

  if (removed.length > 0) {
    void vscode.window.showInformationMessage(t("notification.recallHookUnregisteredClients", removed.join(", ")));
  }
  if (failed.length > 0) {
    void vscode.window.showErrorMessage(t("error.recallHookConfigWriteFailed", failed.join("; ")));
  }
}

export interface RecallHookStatusSummary {
  hookInstalled: boolean;
  hookPath: string;
  registeredClients: Array<{ id: string; label: string; configPath: string; persisted?: boolean }>;
}

export function getRecallHookStatusSummary(): RecallHookStatusSummary {
  const config = vscode.workspace.getConfiguration("agentResume");
  const { panelHome } = resolveConfiguredPanelHome(config);
  const hookPath = getInstalledBundledHookPath(panelHome);
  return {
    hookInstalled: fs.existsSync(hookPath),
    hookPath,
    registeredClients: detectHookClients({ panelHome })
      .filter((client) => client.registered)
      .map((client) => ({
        id: client.id,
        label: client.label,
        configPath: client.configPath,
        ...(client.persisted ? { persisted: true } : {})
      }))
  };
}

export async function configureRecallHookCommand(context: vscode.ExtensionContext): Promise<void> {
  const config = vscode.workspace.getConfiguration("agentResume");
  const { panelHome } = resolveConfiguredPanelHome(config);
  const clients = detectHookClients({ panelHome });
  const registeredCount = clients.filter((client) => client.registered).length;
  const detectedCount = clients.filter((client) => client.installed && !client.persisted).length;

  type ActionId = "register" | "unregister";
  const actions: Array<vscode.QuickPickItem & { id: ActionId }> = [
    {
      id: "register",
      label: `$(plug) ${t("quickpick.recallHookActionRegisterLabel")}`,
      description: t("quickpick.recallHookActionRegisterDescription", detectedCount, registeredCount)
    },
    {
      id: "unregister",
      label: `$(trash) ${t("quickpick.recallHookActionUnregisterLabel")}`,
      description: t("quickpick.recallHookActionUnregisterDescription", registeredCount)
    }
  ];

  const picked = await vscode.window.showQuickPick(actions, {
    title: t("quickpick.recallHookMenuTitle"),
    placeHolder: t("quickpick.recallHookMenuPlaceHolder")
  });
  if (!picked) {
    return;
  }
  if (picked.id === "register") {
    await handleRegisterFlow(context, clients);
  } else {
    await handleUnregisterFlow(clients, panelHome);
  }
}
