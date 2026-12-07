import * as path from "node:path";
import { resolveExecutable } from "./resolveCommand.js";
import type {
  AcpAgentCapabilitiesSummary,
  AcpAgentProvider,
  AcpAuthMethodSummary
} from "./types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

/** Apply per-provider launch argument and environment adjustments before spawning an ACP adapter. */
export function prepareProviderLaunch(
  provider: AcpAgentProvider,
  args: string[],
  env: NodeJS.ProcessEnv,
  projectPath?: string
): { args: string[]; env: NodeJS.ProcessEnv } {
  const nextEnv: NodeJS.ProcessEnv = { ...env };
  let nextArgs = [...args];

  if (provider === "pi" && !nextEnv.PI_ACP_PI_COMMAND) {
    const piExecutable = resolveExecutable("pi", nextEnv.PATH || "");
    if (piExecutable) {
      nextEnv.PI_ACP_PI_COMMAND = piExecutable;
    }
  } else if (provider === "prime") {
    if (!projectPath) {
      throw new Error("Prime Agent ACP requires a project working directory.");
    }
    const cwd = path.resolve(projectPath);
    if (!nextArgs.some((arg) => arg === "--cwd" || arg.startsWith("--cwd="))) {
      nextArgs = [...nextArgs, "--cwd", cwd];
    }
  }

  return { args: nextArgs, env: nextEnv };
}

/** Extra `clientCapabilities._meta` entries needed by specific ACP adapters during `initialize`. */
export function getClientCapabilitiesMeta(
  provider: AcpAgentProvider
): Record<string, unknown> | undefined {
  if (provider === "pi") {
    return { "terminal-auth": true };
  }
  return undefined;
}

/** Return an all-false default capability summary before handshake completes or after dispose. */
export function createDefaultCapabilitiesSummary(): AcpAgentCapabilitiesSummary {
  return {
    loadSession: false,
    resumeSession: false,
    forkSession: false,
    listSessions: false,
    deleteSession: false,
    closeSession: false,
    additionalDirectories: false,
    imageUpload: false,
    audioUpload: false,
    embeddedContext: false,
    mcpHttp: false,
    mcpSse: false,
    mcpAcp: false,
    authLogout: false,
    authStatus: false,
    authMethods: [],
    providers: false,
    steering: false
  };
}

function parseAuthMethods(raw: unknown): AcpAuthMethodSummary[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const methods: AcpAuthMethodSummary[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      continue;
    }
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!id || !name) {
      continue;
    }
    const method: AcpAuthMethodSummary = { id, name };
    if (typeof item.description === "string" && item.description) {
      method.description = item.description;
    }
    if (item.type === "agent" || item.type === "env_var" || item.type === "terminal") {
      method.type = item.type;
    }
    methods.push(method);
  }
  return methods;
}

/** Normalize an ACP `initialize` response into a capability summary for host & UI consumption. */
export function extractCapabilitiesSummary(initResponse: unknown): AcpAgentCapabilitiesSummary {
  if (!isRecord(initResponse)) {
    return createDefaultCapabilitiesSummary();
  }

  const caps = isRecord(initResponse.agentCapabilities) ? initResponse.agentCapabilities : undefined;
  const sessionCaps = caps && isRecord(caps.sessionCapabilities) ? caps.sessionCapabilities : undefined;
  const promptCaps = caps && isRecord(caps.promptCapabilities) ? caps.promptCapabilities : undefined;
  const mcpCaps = caps && isRecord(caps.mcpCapabilities) ? caps.mcpCapabilities : undefined;
  const authCaps = caps && isRecord(caps.auth) ? caps.auth : undefined;
  const capsMeta = caps && isRecord(caps._meta) ? caps._meta : undefined;
  const rootMeta = isRecord(initResponse._meta) ? initResponse._meta : undefined;

  const claudeCodeMeta = capsMeta && isRecord(capsMeta.claudeCode) ? capsMeta.claudeCode : undefined;
  const steeringMeta = rootMeta && isRecord(rootMeta.steering) ? rootMeta.steering : undefined;

  return {
    loadSession: caps?.loadSession === true,
    resumeSession: isRecord(sessionCaps?.resume),
    forkSession: isRecord(sessionCaps?.fork),
    listSessions: isRecord(sessionCaps?.list),
    deleteSession: isRecord(sessionCaps?.delete),
    closeSession: isRecord(sessionCaps?.close),
    additionalDirectories: isRecord(sessionCaps?.additionalDirectories),
    imageUpload: promptCaps?.image === true,
    audioUpload: promptCaps?.audio === true,
    embeddedContext: promptCaps?.embeddedContext === true,
    mcpHttp: mcpCaps?.http === true,
    mcpSse: mcpCaps?.sse === true,
    mcpAcp: mcpCaps?.acp === true,
    authLogout: isRecord(authCaps?.logout),
    authStatus: isRecord(authCaps?.status) || isRecord(capsMeta?.authStatus),
    authMethods: parseAuthMethods(initResponse.authMethods),
    providers: isRecord(caps?.providers),
    steering: Boolean(
      (steeringMeta && steeringMeta.supported === true) ||
        (claudeCodeMeta && claudeCodeMeta.promptQueueing === true)
    )
  };
}
