import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { expandHome } from "../pathUtils";
import { listJsonlFiles } from "../transcript/fs";
import {
  shellQuote,
  type AgentPluginHooks,
  type AgentPluginManifest,
  type AgentMcpEnv,
  type ProviderSyncResult,
  type ProviderSyncSession
} from "../providers/types";

const JSONL_HEAD_READ_BYTES = 32 * 1024;

async function readHeadText(filePath: string, maxBytes: number): Promise<string> {
  const handle = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

function renderShellTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, key: string) => {
    const val = vars[key];
    if (val === undefined) {
      throw new Error(`Missing template variable "{${key}}" while rendering CLI command.`);
    }
    return shellQuote(val);
  });
}

function renderPathTemplate(template: string, manifest: AgentPluginManifest, env: AgentMcpEnv): string {
  const xdg =
    env.xdgConfigHome ||
    process.env.XDG_CONFIG_HOME ||
    path.join(env.homeDir, ".config");
  const appData =
    env.appDataDir ||
    process.env.APPDATA ||
    path.join(env.homeDir, "AppData", "Roaming");
  const rendered = template
    .replace(/\{env:([A-Za-z0-9_]+)\}/g, (_match, name: string) => process.env[name] ?? "")
    .replaceAll("{homeDir}", env.homeDir)
    .replaceAll("{xdgConfigHome}", xdg)
    .replaceAll("{appDataDir}", appData)
    .replaceAll("{platform}", env.platform)
    .replaceAll("{id}", manifest.id);
  const expanded = expandHome(rendered);
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.join(env.homeDir, expanded);
}

function compileDeclarativeJsonlSync(
  manifest: AgentPluginManifest
): NonNullable<AgentPluginHooks["sync"]> {
  const syncSpec = manifest.sync!;
  const providerId = manifest.id;
  const subdir = syncSpec.sessionsSubdir?.trim() || ".";
  const cwdField = syncSpec.cwdField?.trim() || "cwd";
  const titleField = syncSpec.titleField?.trim() || "title";

  return async (ctx): Promise<ProviderSyncResult> => {
    const rootDir = path.join(ctx.homePath, subdir);
    if (!fs.existsSync(rootDir)) {
      return { provider: providerId, sessions: [], missingHome: true };
    }
    const files = await listJsonlFiles(rootDir);
    const sessions: ProviderSyncSession[] = [];
    for (const filePath of files) {
      try {
        const st = await fsp.stat(filePath);
        const content = await readHeadText(filePath, JSONL_HEAD_READ_BYTES);
        const lines = content.split("\n").filter((line) => line.trim());
        if (lines.length === 0) continue;
        let cwd = "";
        let title = "";
        for (const line of lines.slice(0, 20)) {
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (!cwd && typeof parsed[cwdField] === "string") {
              cwd = parsed[cwdField].trim();
            }
            if (!title && typeof parsed[titleField] === "string") {
              title = parsed[titleField].trim();
            }
          } catch {
            // ignore malformed line
          }
        }
        const id = path.basename(filePath, path.extname(filePath));
        sessions.push({
          provider: providerId,
          id,
          title: title || id,
          projectPath: cwd || ctx.homePath,
          nativeProjectPath: cwd || ctx.homePath,
          updatedAt: Math.floor(st.mtimeMs),
          transcriptKind: "jsonl",
          transcriptRefs: JSON.stringify({ kind: "jsonl", paths: [filePath] }),
          sourceSig: `v1:${Math.floor(st.mtimeMs)}:${st.size}`
        });
      } catch {
        // skip unreadable file
      }
    }
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    return { provider: providerId, sessions };
  };
}

/** Fill runtime hooks from declarative manifest fields. Existing hook functions are preserved. */
export function compileDeclarativeRuntime(
  manifest: AgentPluginManifest,
  provided: AgentPluginHooks = {}
): AgentPluginHooks {
  const hooks: AgentPluginHooks = { ...provided };
  if (manifest.capabilities.sync && manifest.sync && !hooks.sync) {
    hooks.sync = compileDeclarativeJsonlSync(manifest);
  }
  const cli = manifest.cli;
  if (cli) {
    hooks.cli = {
      ...(provided.cli ?? {})
    };
    if (cli.resumeTemplate && !hooks.cli.buildResumeCommand) {
      const template = cli.resumeTemplate;
      hooks.cli.buildResumeCommand = (session) =>
        renderShellTemplate(template, { id: session.id, cwd: session.projectPath });
    }
    if (cli.newSessionTemplate && !hooks.cli.buildNewSessionCommand) {
      const template = cli.newSessionTemplate;
      hooks.cli.buildNewSessionCommand = (projectPath) =>
        renderShellTemplate(template, { cwd: projectPath });
    }
    if (cli.handoffTemplate && !hooks.cli.buildHandoffCommand) {
      const template = cli.handoffTemplate;
      hooks.cli.buildHandoffCommand = (ctx) =>
        renderShellTemplate(template, {
          cwd: ctx.projectPath,
          prompt: ctx.prompt,
          handoffFile: ctx.handoffFilePath
        });
    }
  }
  const mcp = manifest.mcp;
  if (mcp && !hooks.mcp?.resolvePaths && mcp.configPath) {
    const configTemplate = mcp.configPath;
    const detectTemplates = mcp.detectPaths ?? [];
    hooks.mcp = {
      ...(provided.mcp ?? {}),
      resolvePaths: (env) => ({
        configPath: renderPathTemplate(configTemplate, manifest, env),
        detectPaths: detectTemplates.map((template) => renderPathTemplate(template, manifest, env))
      })
    };
  }
  const hook = manifest.hook;
  if (hook && !hooks.hook?.resolvePaths && hook.configPath) {
    const configTemplate = hook.configPath;
    const detectTemplates = hook.detectPaths ?? [configTemplate];
    hooks.hook = {
      ...(provided.hook ?? {}),
      resolvePaths: (env) => ({
        configPath: renderPathTemplate(configTemplate, manifest, env),
        detectPaths: detectTemplates.map((template) => renderPathTemplate(template, manifest, env))
      })
    };
  }
  return hooks;
}

export function mergePluginHooks(
  compiled: AgentPluginHooks,
  provided: AgentPluginHooks
): AgentPluginHooks {
  const merged: AgentPluginHooks = {
    ...compiled,
    ...provided,
    cli: compiled.cli || provided.cli ? { ...(compiled.cli ?? {}), ...(provided.cli ?? {}) } : undefined,
    acp: compiled.acp || provided.acp ? { ...(compiled.acp ?? {}), ...(provided.acp ?? {}) } : undefined,
    mcp: compiled.mcp || provided.mcp ? { ...(compiled.mcp ?? {}), ...(provided.mcp ?? {}) } : undefined,
    hook: compiled.hook || provided.hook ? { ...(compiled.hook ?? {}), ...(provided.hook ?? {}) } : undefined,
    extension:
      compiled.extension || provided.extension
        ? { ...(compiled.extension ?? {}), ...(provided.extension ?? {}) }
        : undefined
  };
  if (!merged.cli) delete merged.cli;
  if (!merged.acp) delete merged.acp;
  if (!merged.mcp) delete merged.mcp;
  if (!merged.hook) delete merged.hook;
  if (!merged.extension) delete merged.extension;
  return merged;
}
