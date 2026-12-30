import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import type {
  AgentCapabilities,
  ClientConnection,
  ClientContext,
  RequestPermissionRequest,
  RequestPermissionResponse
} from "@agentclientprotocol/sdk" with { "resolution-mode": "import" };
import { getDefaultAcpAgentLaunch } from "./agentRegistry.js";
import {
  normalizeConfigOptionsArray,
  normalizeSessionConfigOptions
} from "./configNormalization.js";
import * as fsHandlers from "./handlers/fs.js";
import { createHcBackedTerminalHandler, type AcpTerminalHandler } from "./handlers/hcTerminal.js";
import {
  createDefaultCapabilitiesSummary,
  extractCapabilitiesSummary,
  getClientCapabilitiesMeta,
  prepareProviderLaunch
} from "./providerHooks.js";
import { resolveSpawnCommand } from "./resolveCommand.js";
import { resolveProviderExtraPathDirs } from "./providerHooks.js";
import { getAcpSdk } from "./sdk.js";
import type {
  AcpAgentCapabilitiesSummary,
  AcpAgentLaunchConfig,
  AcpAgentProvider,
  AcpConfigOption,
  AcpMcpServer,
  AcpSessionModes,
  SessionUpdatePayload
} from "./types.js";

const STDERR_BUFFER_LIMIT = 2048;
const ACP_HANDSHAKE_TIMEOUT_MS = 60_000;

export type RestoreSessionResult = {
  sessionId: string;
  modes: AcpSessionModes | null;
  configOptions: AcpConfigOption[];
  method: "resume" | "load" | "new";
};

export type AcpPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface AcpConnectionOptions {
  provider: AcpAgentProvider;
  projectPath?: string;
  launchConfig?: AcpAgentLaunchConfig;
  clientName?: string;
  onPermissionRequest: (params: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
  onSessionUpdate: (payload: SessionUpdatePayload) => void;
  onStderr?: (text: string) => void;
  terminalHandler?: AcpTerminalHandler;
  useHc?: boolean;
  mcpServers?: AcpMcpServer[];
}

export class AcpAgentConnection {
  private process?: ChildProcessWithoutNullStreams;
  private connection?: ClientConnection;
  private initialized = false;
  private disposing = false;
  private agentCapabilities?: AgentCapabilities;
  private capabilitiesSummary: AcpAgentCapabilitiesSummary = createDefaultCapabilitiesSummary();
  private stderrBuffer = "";
  private onUnexpectedExit?: (detail: string) => void;
  private readonly terminalHandler: AcpTerminalHandler;
  private readonly ownsTerminalHandler: boolean;

  constructor(private readonly options: AcpConnectionOptions) {
    if (options.terminalHandler) {
      this.terminalHandler = options.terminalHandler;
      this.ownsTerminalHandler = false;
    } else {
      this.terminalHandler = createHcBackedTerminalHandler(options.projectPath, {
        useHc: options.useHc
      });
      this.ownsTerminalHandler = true;
    }
  }

  setOnUnexpectedExit(handler: ((detail: string) => void) | undefined): void {
    this.onUnexpectedExit = handler;
  }

  async connect(): Promise<ClientContext> {
    if (this.connection && this.initialized) {
      return this.connection.agent;
    }

    const acp = await getAcpSdk();
    const launch = this.options.launchConfig ?? getDefaultAcpAgentLaunch(this.options.provider);
    if (!launch) {
      throw new Error(`No ACP launch configuration found for provider "${this.options.provider}".`);
    }
    const spawnSpec = resolveSpawnCommand(
      launch.command,
      process.env,
      launch.env,
      resolveProviderExtraPathDirs(this.options.provider)
    );
    const command = spawnSpec.command;
    const preparedLaunch = prepareProviderLaunch(
      this.options.provider,
      launch.args,
      spawnSpec.env,
      this.options.projectPath
    );
    const env = preparedLaunch.env;
    if (!launch.env || !Object.prototype.hasOwnProperty.call(launch.env, "HC_TERMINAL_ID")) {
      delete env.HC_TERMINAL_ID;
    }
    const args = preparedLaunch.args;
    if (!spawnSpec.resolved && !path.isAbsolute(command) && !command.includes(path.sep)) {
      throw new Error(
        `Command not found: ${launch.command}. Install the agent CLI or configure an absolute path.`
      );
    }

    const useShell =
      process.platform === "win32" && (command.endsWith(".cmd") || command.endsWith(".bat"));
    this.stderrBuffer = "";
    this.disposing = false;
    this.process = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      shell: useShell
    });

    let handshakeComplete = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let spawnError: Error | undefined;

    const processExit = new Promise<void>((resolve) => {
      this.process?.on("exit", (code, signal) => {
        exitCode = code;
        exitSignal = signal;
        if (handshakeComplete && !this.disposing) {
          this.initialized = false;
          const detailParts = [
            signal ? `signal ${signal}` : code != null ? `exit code ${code}` : "process exited"
          ];
          const stderr = this.stderrBuffer.trim();
          if (stderr) {
            detailParts.push(stderr.slice(-160));
          }
          this.onUnexpectedExit?.(detailParts.join(" — "));
        }
        resolve();
      });
    });

    this.process.on("error", (error) => {
      spawnError = error instanceof Error ? error : new Error(String(error));
    });

    this.process.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      this.stderrBuffer = (this.stderrBuffer + text).slice(-STDERR_BUFFER_LIMIT);
      this.options.onStderr?.(text);
    });

    const input = Writable.toWeb(this.process.stdin) as WritableStream<Uint8Array>;
    const output = Readable.toWeb(this.process.stdout) as ReadableStream<Uint8Array>;
    const stream = acp.ndJsonStream(input, output);
    const app = acp
      .client({ name: this.options.clientName ?? "agent-resume-acp-host" })
      .onRequest(acp.methods.client.session.requestPermission, (ctx) =>
        this.options.onPermissionRequest(ctx.params)
      )
      .onRequest(acp.methods.client.fs.readTextFile, (ctx) => fsHandlers.readTextFile(ctx.params))
      .onRequest(acp.methods.client.fs.writeTextFile, (ctx) => fsHandlers.writeTextFile(ctx.params))
      .onRequest(acp.methods.client.terminal.create, (ctx) =>
        this.terminalHandler.createTerminal(ctx.params)
      )
      .onRequest(acp.methods.client.terminal.output, (ctx) =>
        this.terminalHandler.terminalOutput(ctx.params)
      )
      .onRequest(acp.methods.client.terminal.release, (ctx) =>
        this.terminalHandler.releaseTerminal(ctx.params)
      )
      .onRequest(acp.methods.client.terminal.waitForExit, (ctx) =>
        this.terminalHandler.waitForTerminalExit(ctx.params)
      )
      .onRequest(acp.methods.client.terminal.kill, (ctx) =>
        this.terminalHandler.killTerminal(ctx.params)
      )
      .onNotification(acp.methods.client.session.update, (ctx) => {
        this.options.onSessionUpdate({
          sessionId: ctx.params.sessionId,
          update: ctx.params.update as SessionUpdatePayload["update"]
        });
      });

    this.connection = app.connect(stream);

    let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const clientMeta = getClientCapabilitiesMeta(this.options.provider);
      const initResponse = await Promise.race([
        this.connection.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: true },
            terminal: true,
            session: {
              configOptions: {
                boolean: {}
              }
            },
            plan: {},
            ...(clientMeta ? { _meta: clientMeta } : {})
          }
        }),
        new Promise<never>((_, reject) => {
          handshakeTimer = setTimeout(() => {
            reject(
              new Error(
                `ACP handshake timed out after ${Math.round(ACP_HANDSHAKE_TIMEOUT_MS / 1000)}s ` +
                  `(command: ${command} ${args.join(" ")}).`
              )
            );
          }, ACP_HANDSHAKE_TIMEOUT_MS);
        })
      ]);
      this.agentCapabilities = initResponse.agentCapabilities;
      this.capabilitiesSummary = extractCapabilitiesSummary(initResponse, this.options.provider);
      handshakeComplete = true;
    } catch (error) {
      this.dispose();
      if (spawnError) {
        throw this.wrapConnectError(spawnError, handshakeComplete, exitCode, exitSignal);
      }
      if (exitCode != null || exitSignal != null) {
        throw this.wrapConnectError(error, handshakeComplete, exitCode, exitSignal);
      }
      await Promise.race([processExit, new Promise<void>((resolve) => setTimeout(resolve, 500))]);
      throw this.wrapConnectError(error, handshakeComplete, exitCode, exitSignal);
    } finally {
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
      }
    }

    this.initialized = true;
    return this.connection.agent;
  }

  private wrapConnectError(
    error: unknown,
    handshakeComplete: boolean,
    exitCode: number | null,
    exitSignal: NodeJS.Signals | null
  ): Error {
    const baseMessage = error instanceof Error ? error.message : String(error);
    const details: string[] = [];
    if (!handshakeComplete) {
      details.push(`${this.options.provider} agent exited before ACP handshake`);
      if (exitSignal) {
        details.push(`signal ${exitSignal}`);
      } else if (exitCode != null) {
        details.push(`exit code ${exitCode}`);
      }
    }
    const stderr = this.stderrBuffer.trim();
    if (stderr) {
      details.push(stderr);
    }
    if (!details.length) {
      return error instanceof Error ? error : new Error(baseMessage);
    }
    return new Error(`${baseMessage}: ${details.join(" — ")}`);
  }

  private buildSession(agent: ClientContext, cwd: string) {
    let builder = agent.buildSession(cwd);
    for (const server of this.options.mcpServers ?? []) {
      builder = builder.withMcpServer(server);
    }
    return builder;
  }

  async startSession(
    projectPath: string
  ): Promise<{ sessionId: string; modes: AcpSessionModes | null; configOptions: AcpConfigOption[] }> {
    const cwd = assertExistingDirectory(projectPath);
    const agent = await this.connect();
    const response = await this.buildSession(agent, cwd).start();
    const normalized = normalizeSessionConfigOptions(
      response.newSessionResponse as Record<string, unknown>
    );
    return {
      sessionId: response.sessionId,
      modes: normalized.modes,
      configOptions: normalized.configOptions
    };
  }

  async restoreSession(
    acpSessionId: string,
    projectPath: string,
    hooks?: {
      onBeforeRestoreMethod?: (method: "load" | "resume") => void;
      onAfterRestoreMethod?: (method: "load" | "resume") => void;
    }
  ): Promise<RestoreSessionResult> {
    const cwd = assertExistingDirectory(projectPath);
    const agent = await this.connect();
    const acp = await getAcpSdk();
    const params = { sessionId: acpSessionId, cwd, mcpServers: this.options.mcpServers ?? [] };

    const restoreMethods: Array<"load" | "resume"> = [];
    if (this.agentCapabilities?.loadSession) {
      restoreMethods.push("load");
    }
    if (supportsSessionResume(this.agentCapabilities)) {
      restoreMethods.push("resume");
    }

    for (const method of restoreMethods) {
      try {
        hooks?.onBeforeRestoreMethod?.(method);
        const response = await agent.request(
          method === "load" ? acp.methods.agent.session.load : acp.methods.agent.session.resume,
          params
        );
        const normalized = normalizeSessionConfigOptions(response as Record<string, unknown>);
        return {
          sessionId: acpSessionId,
          modes: normalized.modes,
          configOptions: normalized.configOptions,
          method
        };
      } catch (error) {
        console.warn(
          `[ACP ${this.options.provider}] session/${method} failed for ${acpSessionId}:`,
          error instanceof Error ? error.message : error
        );
      } finally {
        hooks?.onAfterRestoreMethod?.(method);
      }
    }

    const response = await this.buildSession(agent, cwd).start();
    const normalized = normalizeSessionConfigOptions(
      response.newSessionResponse as Record<string, unknown>
    );
    return {
      sessionId: response.sessionId,
      modes: normalized.modes,
      configOptions: normalized.configOptions,
      method: "new"
    };
  }

  getCapabilities(): AcpAgentCapabilitiesSummary {
    return {
      ...this.capabilitiesSummary,
      authMethods: [...this.capabilitiesSummary.authMethods]
    };
  }

  supportsImageUpload(): boolean {
    return this.capabilitiesSummary.imageUpload;
  }

  async setMode(acpSessionId: string, modeId: string): Promise<void> {
    const agent = await this.connect();
    const acp = await getAcpSdk();
    await agent.request(acp.methods.agent.session.setMode, {
      sessionId: acpSessionId,
      modeId
    });
  }

  async setModel(acpSessionId: string, modelId: string): Promise<void> {
    const agent = await this.connect();
    await agent.request("session/set_model", {
      sessionId: acpSessionId,
      modelId
    });
  }

  async setConfigOption(
    acpSessionId: string,
    configId: string,
    value: string | boolean,
    valueType: "select" | "boolean" = "select"
  ): Promise<AcpConfigOption[] | null> {
    const agent = await this.connect();
    const acp = await getAcpSdk();
    const payload =
      valueType === "boolean"
        ? {
            sessionId: acpSessionId,
            configId,
            type: "boolean" as const,
            value: Boolean(value)
          }
        : {
            sessionId: acpSessionId,
            configId,
            value: String(value)
          };
    const response = await agent.request(acp.methods.agent.session.setConfigOption, payload);
    const rawOptions = (response as Record<string, unknown> | null | undefined)?.configOptions;
    if (!Array.isArray(rawOptions)) {
      return null;
    }
    return normalizeConfigOptionsArray(rawOptions);
  }

  async prompt(acpSessionId: string, blocks: AcpPromptBlock[]): Promise<{ stopReason: string }> {
    if (!blocks.length) {
      throw new Error("Prompt must include at least one content block.");
    }
    const hasImage = blocks.some((block) => block.type === "image");
    if (hasImage && !this.supportsImageUpload()) {
      throw new Error(`${this.options.provider} does not support image uploads.`);
    }
    const agent = await this.connect();
    const acp = await getAcpSdk();
    return agent.request(acp.methods.agent.session.prompt, {
      sessionId: acpSessionId,
      prompt: blocks
    });
  }

  async cancel(acpSessionId: string): Promise<void> {
    const agent = await this.connect();
    const acp = await getAcpSdk();
    await agent.notify(acp.methods.agent.session.cancel, { sessionId: acpSessionId });
  }

  dispose(): void {
    this.disposing = true;
    this.onUnexpectedExit = undefined;
    if (this.connection) {
      this.connection.close();
      this.connection = undefined;
    }
    if (this.process) {
      this.process.kill();
      this.process = undefined;
    }
    if (this.ownsTerminalHandler) {
      this.terminalHandler.dispose();
    }
    this.initialized = false;
    this.agentCapabilities = undefined;
    this.capabilitiesSummary = createDefaultCapabilitiesSummary();
  }
}

function assertExistingDirectory(projectPath: string): string {
  const cwd = path.resolve(projectPath);
  let isDir = false;
  try {
    isDir = fs.existsSync(cwd) && fs.statSync(cwd).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new Error(`Project directory does not exist: ${cwd}`);
  }
  return cwd;
}

function supportsSessionResume(capabilities?: AgentCapabilities): boolean {
  const resume = capabilities?.sessionCapabilities?.resume;
  return resume != null && typeof resume === "object";
}
