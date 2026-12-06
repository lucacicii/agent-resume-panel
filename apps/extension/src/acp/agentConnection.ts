import {
  AcpAgentConnection as CoreAcpAgentConnection,
  normalizeConfigOptionsArray,
  normalizeSessionConfigOptions,
  type AcpPromptBlock,
  type AcpSessionModes,
  type AcpTerminalHandler,
  type RestoreSessionResult
} from "@agent-resume/acp-host";
import { loadAcpAgentLaunch } from "./config";
import * as permissionHandlers from "./handlers/permission";
import * as terminalHandlers from "./handlers/terminal";
import { publishSessionUpdate } from "./sessionUpdateBus";
import type { AcpAgentProvider, AcpConfigOption } from "./types";

export {
  normalizeConfigOptionsArray,
  normalizeSessionConfigOptions,
  type AcpPromptBlock,
  type AcpSessionModes,
  type RestoreSessionResult
};

const vscodeTerminalHandler: AcpTerminalHandler = {
  createTerminal: (params) => terminalHandlers.createTerminal(params),
  terminalOutput: (params) => terminalHandlers.terminalOutput(params),
  releaseTerminal: (params) => terminalHandlers.releaseTerminal(params),
  waitForTerminalExit: (params) => terminalHandlers.waitForTerminalExit(params),
  killTerminal: (params) => terminalHandlers.killTerminal(params),
  dispose: () => {}
};

/**
 * Thin VS Code adapter around `@agent-resume/acp-host`'s single `AcpAgentConnection` engine.
 * Used when Herdr hosting is disabled or unavailable (e.g. Windows / no local `hc`).
 */
export class AcpAgentConnection {
  private readonly inner: CoreAcpAgentConnection;

  constructor(provider: AcpAgentProvider, projectPath?: string) {
    this.inner = new CoreAcpAgentConnection({
      provider,
      projectPath,
      launchConfig: loadAcpAgentLaunch(provider),
      clientName: "agent-resume-panel",
      onPermissionRequest: (params) => permissionHandlers.requestPermission(params),
      onSessionUpdate: (payload) => publishSessionUpdate(payload),
      onStderr: (text) => console.error(`[ACP ${provider}]`, text),
      terminalHandler: vscodeTerminalHandler
    });
  }

  setOnUnexpectedExit(handler: ((detail: string) => void) | undefined): void {
    this.inner.setOnUnexpectedExit(handler);
  }

  startSession(projectPath: string) {
    return this.inner.startSession(projectPath);
  }

  restoreSession(acpSessionId: string, projectPath: string): Promise<RestoreSessionResult> {
    return this.inner.restoreSession(acpSessionId, projectPath);
  }

  supportsImageUpload(): boolean {
    return this.inner.supportsImageUpload();
  }

  setMode(acpSessionId: string, modeId: string): Promise<void> {
    return this.inner.setMode(acpSessionId, modeId);
  }

  setConfigOption(
    acpSessionId: string,
    configId: string,
    value: string | boolean,
    valueType: "select" | "boolean" = "select"
  ): Promise<AcpConfigOption[] | null> {
    return this.inner.setConfigOption(acpSessionId, configId, value, valueType);
  }

  prompt(acpSessionId: string, blocks: AcpPromptBlock[]): Promise<{ stopReason: string }> {
    return this.inner.prompt(acpSessionId, blocks);
  }

  cancel(acpSessionId: string): Promise<void> {
    return this.inner.cancel(acpSessionId);
  }

  dispose(): void {
    this.inner.dispose();
  }
}
