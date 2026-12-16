import * as os from "node:os";
import * as path from "node:path";
import { providerRegistry } from "@agent-resume/core";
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
  const plugin = providerRegistry.get(provider);
  const hook = plugin?.hooks.acp?.prepareLaunch;
  if (hook) {
    return hook({
      args,
      env,
      projectPath,
      resolveExecutable: (name, pathEnv) => resolveExecutable(name, pathEnv) ?? undefined
    });
  }
  return { args: [...args], env: { ...env } };
}

/** Expand manifest-declared ACP extra PATH directories, skipping templates with unresolved env vars. */
export function resolveProviderExtraPathDirs(provider: AcpAgentProvider): string[] {
  const templates = providerRegistry.get(provider)?.manifest.acp?.extraPathDirs ?? [];
  const dirs: string[] = [];
  for (const template of templates) {
    let unresolved = false;
    const expanded = template.replace(/\{homeDir\}/g, os.homedir()).replace(
      /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g,
      (_match, name: string) => {
        const value = process.env[name]?.trim();
        if (!value) {
          unresolved = true;
          return "";
        }
        return value;
      }
    );
    if (!unresolved && expanded.trim()) {
      dirs.push(path.resolve(expanded));
    }
  }
  return dirs;
}

function readDottedPath(value: unknown, dotted: string): unknown {
  let current = value;
  for (const segment of dotted.split(".")) {
    if (!isRecord(current) || !segment) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

/** Extra `clientCapabilities._meta` entries needed by specific ACP adapters during `initialize`. */
export function getClientCapabilitiesMeta(
  provider: AcpAgentProvider
): Record<string, unknown> | undefined {
  return providerRegistry.get(provider)?.manifest.acp?.clientCapabilitiesMeta;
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
export function extractCapabilitiesSummary(
  initResponse: unknown,
  provider?: AcpAgentProvider
): AcpAgentCapabilitiesSummary {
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

  const steeringMeta = rootMeta && isRecord(rootMeta.steering) ? rootMeta.steering : undefined;
  const steeringPaths = provider
    ? providerRegistry.get(provider)?.manifest.acp?.steeringPaths ?? []
    : [];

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
        steeringPaths.some((dotted) => readDottedPath(initResponse, dotted) === true)
    )
  };
}
