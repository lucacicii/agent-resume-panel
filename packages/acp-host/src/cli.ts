import * as crypto from "node:crypto";
import * as path from "node:path";
import { PluginManager, providerRegistry } from "@agent-resume/core";
import { getAcpProviders, isAcpAgentProvider } from "./agentRegistry.js";
import { AcpSessionHost } from "./sessionHost.js";
import { acpHostSocketPath, defaultPanelHome, expandHomePath } from "./store.js";
import { AcpTerminalTui } from "./tui.js";
import type { AcpAgentLaunchConfig, AcpAgentProvider, AcpMcpServer } from "./types.js";
import { AcpHostUdsServer } from "./udsServer.js";

interface CliArgs {
  provider: AcpAgentProvider;
  chatId?: string;
  cwd: string;
  panelHome: string;
  title?: string;
  socketPath?: string;
  initialPrompt?: string;
  autoApprove: boolean;
  launchConfig?: AcpAgentLaunchConfig;
  mcpServers?: AcpMcpServer[];
  recordSource?: string;
  noTui: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let provider = providerRegistry.defaultAcpProviderId() as AcpAgentProvider;
  let chatId: string | undefined;
  let cwd = process.cwd();
  let panelHome = defaultPanelHome();
  let title: string | undefined;
  let socketPath: string | undefined;
  let initialPrompt: string | undefined;
  let autoApprove = false;
  let command: string | undefined;
  let argsJson: string | undefined;
  let envJson: string | undefined;
  let mcpServersJson: string | undefined;
  let recordSource: string | undefined;
  let noTui = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case "-h":
      case "--help":
        help = true;
        break;
      case "--provider":
      case "-p": {
        const val = next() ?? "";
        if (!isAcpAgentProvider(val)) {
          throw new Error(`Unsupported provider "${val}". Supported: ${getAcpProviders().join(", ")}`);
        }
        provider = val;
        break;
      }
      case "--chat-id":
        chatId = next()?.trim() || undefined;
        break;
      case "--cwd":
        cwd = path.resolve(expandHomePath(next() ?? process.cwd()));
        break;
      case "--panel-home":
        panelHome = path.resolve(expandHomePath(next() ?? defaultPanelHome()));
        break;
      case "--title":
        title = next()?.trim() || undefined;
        break;
      case "--socket":
        socketPath = next()?.trim() || undefined;
        break;
      case "--prompt":
      case "--initial-prompt":
        initialPrompt = next() || undefined;
        break;
      case "--auto-approve":
        autoApprove = true;
        break;
      case "--command":
        command = next()?.trim() || undefined;
        break;
      case "--args-json":
        argsJson = next();
        break;
      case "--env-json":
        envJson = next();
        break;
      case "--mcp-servers-json":
        mcpServersJson = next();
        break;
      case "--record-source":
        recordSource = next()?.trim() || undefined;
        break;
      case "--no-tui":
        noTui = true;
        break;
      default:
        if (!arg.startsWith("-") && !initialPrompt) {
          initialPrompt = arg;
        }
        break;
    }
  }

  let launchConfig: AcpAgentLaunchConfig | undefined;
  if (command) {
    const parsedArgs = argsJson ? (JSON.parse(argsJson) as string[]) : [];
    const parsedEnv = envJson ? (JSON.parse(envJson) as Record<string, string>) : undefined;
    launchConfig = {
      command,
      args: Array.isArray(parsedArgs) ? parsedArgs : [],
      ...(parsedEnv && Object.keys(parsedEnv).length ? { env: parsedEnv } : {})
    };
  }

  let mcpServers: AcpMcpServer[] | undefined;
  if (mcpServersJson) {
    const parsed = JSON.parse(mcpServersJson) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error("--mcp-servers-json must be a JSON array");
    }
    mcpServers = parsed as AcpMcpServer[];
  }

  return {
    provider,
    chatId,
    cwd,
    panelHome,
    title,
    socketPath,
    initialPrompt,
    autoApprove,
    launchConfig,
    mcpServers,
    recordSource,
    noTui,
    help
  };
}

function printHelp(): void {
  process.stdout.write(
    [
      "arp-acp — Agent Resume Panel ACP host for Herdr terminals",
      "",
      "Usage:",
      "  arp-acp --provider <provider> [options]",
      "",
      "Options:",
      `  -p, --provider <name>   ACP provider (${getAcpProviders().join("|")}), default: ${providerRegistry.defaultAcpProviderId()}`,
      "  --chat-id <id>          Existing or new ARP chat ID",
      "  --cwd <dir>             Project working directory (default: current directory)",
      "  --panel-home <dir>      ARP data directory (default: ~/.agent-resume-panel)",
      "  --title <text>          Initial chat title",
      "  --socket <path>         Unix Domain Socket path for rich UI attach",
      "  --prompt <text>         Optional initial prompt to send once connected",
      "  --auto-approve          Auto-approve ACP tool permission requests",
      "  --command <cmd>         Override ACP adapter command",
      "  --args-json <json>      Override ACP adapter args as JSON array",
      "  --env-json <json>       Extra env vars as JSON object",
      "  --mcp-servers-json <json> ACP mcpServers array passed to session/new",
      "  --record-source <source> Record source tag (e.g. long-chat)",
      "  --no-tui                Headless mode (UDS bridge only)",
      "  -h, --help              Show this help",
      ""
    ].join("\n")
  );
}

function extractPanelHome(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--panel-home") {
      return path.resolve(expandHomePath(argv[i + 1] ?? defaultPanelHome()));
    }
  }
  return path.resolve(expandHomePath(defaultPanelHome()));
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (!argv.includes("-h") && !argv.includes("--help")) {
    const pluginManager = new PluginManager({
      panelHome: extractPanelHome(argv),
      registry: providerRegistry,
      host: "acp-host"
    });
    await pluginManager.reload();
  }
  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    return;
  }

  const chatId = args.chatId ?? crypto.randomUUID();
  const resolvedSocketPath = args.socketPath || acpHostSocketPath(args.panelHome, chatId);

  const host = new AcpSessionHost({
    panelHome: args.panelHome,
    chatId,
    provider: args.provider,
    projectPath: args.cwd,
    title: args.title,
    launchConfig: args.launchConfig,
    autoApprovePermissions: args.autoApprove,
    socketPath: resolvedSocketPath,
    useHc: true,
    mcpServers: args.mcpServers,
    recordSource: args.recordSource
  });

  let server: AcpHostUdsServer | undefined;
  let tui: AcpTerminalTui | undefined;
  let exiting = false;

  const shutdown = async (reason = "shutdown") => {
    if (exiting) return;
    exiting = true;
    host.notifyClosing(reason);
    tui?.close();
    await server?.close().catch(() => undefined);
    host.dispose();
    process.exit(0);
  };

  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGHUP", () => void shutdown("SIGHUP"));
  if (args.noTui) {
    process.once("SIGINT", () => void shutdown("SIGINT"));
  }

  // 1. Load/create record synchronously first (<20ms).
  await host.prepare();

  // 2. Listen on UDS BEFORE adapter handshake so clients attach immediately and see `connecting`.
  server = new AcpHostUdsServer(host, resolvedSocketPath);
  await server.start();

  if (!args.noTui) {
    tui = new AcpTerminalTui({ host, onExit: () => shutdown("user_exit") });
    tui.start();
  }

  // 3. Connect to the underlying ACP adapter in-process while UDS & TUI are already live.
  await host.connectAgent();

  if (args.initialPrompt) {
    await host.sendMessage(args.initialPrompt);
  }
}

void main().catch((err) => {
  process.stderr.write(`arp-acp error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
