import * as fs from "node:fs";
import * as vscode from "vscode";
import {
  acpHostSocketPath,
  probeAcpHostSocket,
  resolveSpawnCommand,
  type AcpAgentLaunchConfig,
  type AcpMcpServer,
  type AcpSessionRecord
} from "@agent-resume/acp-host";
import { deriveSpaceNameFromFolder } from "../herdr/naming";
import { extractHerdrAcpTerminalMeta } from "../status/types";
import { getHerdrSessionTracker, notifyHerdrUsed } from "../terminal/herdrTerminal";
import { acpHerdrHostMode } from "./config";

export interface LiveHerdrAcpEndpoint {
  socketPath: string;
  terminalAddress?: string;
}

/**
 * Look up an already-running `arp-acp` host socket for `chatId` via either
 * `hc` terminal labels (`arp.acp.chat_id`) or the canonical socket path.
 */
export async function findLiveHerdrAcpSocket(
  chatId: string,
  panelHome: string
): Promise<LiveHerdrAcpEndpoint | undefined> {
  if (process.platform === "win32") {
    return undefined;
  }
  const tracker = getHerdrSessionTracker();

  if (tracker?.isDaemonAvailable()) {
    for (const term of tracker.getTerminals()) {
      if (term.state !== "live") {
        continue;
      }
      const meta = extractHerdrAcpTerminalMeta(term);
      if (meta?.chatId !== chatId) {
        continue;
      }
      const sock = meta.socketPath?.trim();
      if (sock && (await probeAcpHostSocket(sock))) {
        return { socketPath: sock, terminalAddress: term.address };
      }
      const defaultSockForMatch = acpHostSocketPath(meta.panelHome || panelHome, chatId);
      if (defaultSockForMatch !== sock && (await probeAcpHostSocket(defaultSockForMatch))) {
        return { socketPath: defaultSockForMatch, terminalAddress: term.address };
      }
    }
  }

  const defaultSock = acpHostSocketPath(panelHome, chatId);
  if (await probeAcpHostSocket(defaultSock)) {
    return { socketPath: defaultSock };
  }
  return undefined;
}

/**
 * Stop an incompatible live `arp-acp` Herdr host (e.g. missing required MCP servers)
 * so a fresh host can be launched cleanly on the same `chatId`.
 */
export async function killHerdrAcpHost(endpoint: LiveHerdrAcpEndpoint): Promise<boolean> {
  if (process.platform === "win32" || !endpoint.terminalAddress) {
    return false;
  }
  const tracker = getHerdrSessionTracker();
  if (!tracker?.isDaemonAvailable()) {
    return false;
  }
  await tracker.client.call("terminal.kill", { terminal: endpoint.terminalAddress }).catch(() => undefined);
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (!(await probeAcpHostSocket(endpoint.socketPath, 150))) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await tracker.refresh().catch(() => undefined);
  return !(await probeAcpHostSocket(endpoint.socketPath, 150));
}

/**
 * Ensure a live `arp-acp` host is running in a `herdr-core` (`hc`) terminal for `record`.
 * Pure discovery/launcher boundary: knows nothing about Webview or AcpChatPanel internals.
 */
export async function ensureHerdrAcpHost(params: {
  extensionUri: vscode.Uri;
  record: AcpSessionRecord;
  panelHome: string;
  cwd: string;
  launchConfig: AcpAgentLaunchConfig;
  autoApprove: boolean;
  mcpServers?: AcpMcpServer[];
}): Promise<LiveHerdrAcpEndpoint | undefined> {
  if (process.platform === "win32") {
    return undefined;
  }

  // Always attach if a live host socket already exists for this chatId (e.g. started from Herdr.app).
  const existing = await findLiveHerdrAcpSocket(params.record.id, params.panelHome);
  if (existing) {
    return existing;
  }

  if (acpHerdrHostMode() === "off") {
    return undefined;
  }

  const config = vscode.workspace.getConfiguration("agentResume");
  if (!config.get<boolean>("herdrEnabled", true)) {
    return undefined;
  }

  const tracker = getHerdrSessionTracker();
  if (!tracker) {
    return undefined;
  }
  if (!tracker.isDaemonAvailable()) {
    const ready = await tracker.ensureDaemonReady();
    if (!ready.available) {
      return undefined;
    }
  }

  const bundlePath = vscode.Uri.joinPath(params.extensionUri, "out", "arp-acp.cjs").fsPath;
  if (!fs.existsSync(bundlePath)) {
    return undefined;
  }

  const nodeSpec = resolveSpawnCommand("node", process.env);
  const nodeBin = nodeSpec.resolved ? nodeSpec.command : process.execPath;
  const socketPath = acpHostSocketPath(params.panelHome, params.record.id);

  const argv: string[] = [
    nodeBin,
    bundlePath,
    "--chat-id",
    params.record.id,
    "--provider",
    params.record.provider,
    "--cwd",
    params.cwd,
    "--panel-home",
    params.panelHome,
    "--title",
    params.record.title,
    "--socket",
    socketPath,
    "--command",
    params.launchConfig.command,
    "--args-json",
    JSON.stringify(params.launchConfig.args)
  ];
  if (params.launchConfig.env && Object.keys(params.launchConfig.env).length) {
    argv.push("--env-json", JSON.stringify(params.launchConfig.env));
  }
  if (params.autoApprove) {
    argv.push("--auto-approve");
  }
  if (params.mcpServers && params.mcpServers.length > 0) {
    argv.push("--mcp-servers-json", JSON.stringify(params.mcpServers));
  }
  if (params.record.source) {
    argv.push("--record-source", params.record.source);
  }

  const labels: Record<string, string> = {
    "arp.acp.chat_id": params.record.id,
    "arp.acp.provider": params.record.provider,
    "arp.acp.sock": socketPath,
    workspace: params.cwd
  };

  let createdAddress: string;
  try {
    const created = await tracker.client.runTerminal({
      cwd: params.cwd,
      argv,
      keep: false,
      labels
    });
    createdAddress = created.address;
  } catch {
    return undefined;
  }

  const targetSpaceId = tracker.getSpaceByFolder(params.cwd)?.id;
  if (targetSpaceId && tracker.herdrApp.isAvailable()) {
    await tracker.herdrApp.keepTerminalInSpace(createdAddress, targetSpaceId).catch(() => undefined);
  } else if (tracker.herdrApp.isAvailable()) {
    await tracker.herdrApp
      .ensureSpaceForTerminal(deriveSpaceNameFromFolder(params.cwd), params.cwd, createdAddress)
      .catch(() => undefined);
  }

  // Host binds UDS before adapter handshake (~100-300ms); wait up to 8s and kill on failure
  // so we never leave a second live ACP engine behind when falling back.
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (await probeAcpHostSocket(socketPath, 300)) {
      void tracker.refresh();
      notifyHerdrUsed(tracker);
      return { socketPath, terminalAddress: createdAddress };
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  await tracker.client.call("terminal.kill", { terminal: createdAddress }).catch(() => undefined);
  return undefined;
}
