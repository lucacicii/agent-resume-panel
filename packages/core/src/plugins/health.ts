import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { extractJsonlFilesTurns } from "../search/extract";
import { compileDeclarativeRuntime } from "./compiler";
import { hashPluginDirectory } from "./loader";
import { validateAgentPluginManifest } from "./manifest";
import type {
  AgentPluginSelfCheckContext,
  AgentPluginSelfCheckItem,
  AgentSearchTurn,
  AgentSearchTurnRefs,
  AgentSettingValue,
  ResolvedAgentPlugin
} from "../providers/types";

export type PluginHealthStatus = "ok" | "warn" | "error" | "skipped";

export interface PluginHealthCheck {
  id: string;
  status: PluginHealthStatus;
  message: string;
  detail?: string;
}

export interface PluginHealthReport {
  id: string;
  label: string;
  version: string;
  source: "builtin" | "external";
  status: "ok" | "warn" | "error";
  checks: PluginHealthCheck[];
}

export interface PluginSelfCheckOptions {
  panelHome: string;
  env?: NodeJS.ProcessEnv;
  /** Resolved home directory for a plugin (configured/env/default). */
  resolveHome?: (plugin: ResolvedAgentPlugin) => string | undefined;
  /** Resolved plugin setting values for a plugin. */
  optionsFor?: (plugin: ResolvedAgentPlugin) => Record<string, AgentSettingValue | undefined>;
  /** Run a read-only sync + preview smoke test. Defaults to true. */
  runSmoke?: boolean;
  projectPathForSmoke?: string;
  log?: (message: string) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function expandHomeValue(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return input;
}

function expandTilde(input: string): string {
  return expandHomeValue(input);
}

function acpEnvFor(manifest: ResolvedAgentPlugin["manifest"], env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const extras = (manifest.acp?.extraPathDirs ?? [])
    .map((dir) =>
      expandHomeValue(
        dir
          .replaceAll("{homeDir}", os.homedir())
          .replaceAll("{id}", manifest.id)
          .replace(/\{env:([A-Za-z0-9_]+)\}/g, (_match, name: string) => env[name] ?? "")
      )
    )
    .filter(Boolean);
  if (extras.length === 0) return env;
  return { ...env, PATH: [...extras, env.PATH ?? ""].filter(Boolean).join(path.delimiter) };
}

function shellSplit(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = undefined;
      } else if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += input[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else if (ch === "\\" && i + 1 < input.length) {
      current += input[++i];
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

/** Extract the executable token from a shell command line (skips env vars and `cd ... &&`). */
export function firstCommandToken(commandLine: string): string | undefined {
  for (const segment of commandLine.split(/&&|\|\||;|\n/)) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const tokens = shellSplit(trimmed);
    while (tokens[0] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens.shift();
    const token = tokens[0];
    if (!token || token === "cd" || token === "export" || token === "set") continue;
    return token;
  }
  return undefined;
}

export function resolveExecutablePath(
  token: string,
  env: NodeJS.ProcessEnv = process.env
): { path?: string; checked: string[] } {
  if (!token) return { checked: [] };
  const isExplicit = token.includes("/") || token.startsWith(".");
  if (isExplicit) {
    const candidate = path.resolve(expandTilde(token));
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return { path: candidate, checked: [candidate] };
    } catch {
      return { checked: [candidate] };
    }
  }
  const checked: string[] = [];
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, token);
    checked.push(candidate);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return { path: candidate, checked };
    } catch {
      // keep looking
    }
  }
  return { checked };
}

function checkExecutable(
  id: string,
  command: string,
  env: NodeJS.ProcessEnv,
  checks: PluginHealthCheck[]
): void {
  const token = firstCommandToken(command);
  if (!token) {
    checks.push({ id, status: "warn", message: "Command is empty", detail: command });
    return;
  }
  const { path: resolved, checked } = resolveExecutablePath(token, env);
  if (resolved) {
    checks.push({ id, status: "ok", message: `Executable resolved: ${resolved}` });
    return;
  }
  const explicit = token.includes("/") || token.startsWith(".");
  checks.push({
    id,
    status: explicit ? "error" : "warn",
    message: explicit
      ? `Executable not found or not executable: ${expandTilde(token)}`
      : `Executable "${token}" not found in PATH`,
    ...(checked.length > 0 ? { detail: `Searched: ${checked.join(path.delimiter)}` } : {})
  });
}

function validateSessionShape(session: unknown): string[] {
  if (!session || typeof session !== "object") return ["session is not an object"];
  const record = session as Record<string, unknown>;
  const problems: string[] = [];
  if (typeof record.id !== "string" || !record.id) problems.push("missing string id");
  if (typeof record.title !== "string") problems.push("missing string title");
  if (typeof record.projectPath !== "string") problems.push("missing string projectPath");
  if (typeof record.updatedAt !== "number" || !Number.isFinite(record.updatedAt)) problems.push("missing numeric updatedAt");
  if (record.transcriptRefs !== undefined) {
    if (typeof record.transcriptRefs !== "string") {
      problems.push("transcriptRefs is not a JSON string");
    } else {
      try {
        JSON.parse(record.transcriptRefs);
      } catch {
        problems.push("transcriptRefs is not valid JSON");
      }
    }
  }
  return problems;
}

function validateTurnShape(turn: unknown): string | undefined {
  if (!turn || typeof turn !== "object") return "turn is not an object";
  const record = turn as Record<string, unknown>;
  if (typeof record.index !== "number") return "turn.index missing";
  if (record.role !== "user" && record.role !== "assistant") return `unexpected role ${String(record.role)}`;
  if (typeof record.text !== "string") return "turn.text missing";
  return undefined;
}

function pushCustomSelfChecks(
  result: unknown,
  checks: PluginHealthCheck[]
): void {
  if (result === undefined || result === null) return;
  let items: unknown;
  if (Array.isArray(result)) items = result;
  else if (typeof result === "object" && "items" in result) items = result.items;
  else {
    checks.push({ id: "self-check", status: "warn", message: "selfCheck hook returned an invalid result" });
    return;
  }
  if (!Array.isArray(items)) {
    checks.push({ id: "self-check", status: "warn", message: "selfCheck hook returned an invalid result" });
    return;
  }
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    let itemId = "item";
    let itemStatus: PluginHealthStatus = "warn";
    let itemMessage = "";
    let itemDetail: string | undefined;
    if ("id" in item && typeof item.id === "string" && item.id) itemId = item.id;
    if (
      "status" in item &&
      (item.status === "ok" || item.status === "warn" || item.status === "error" || item.status === "skipped")
    ) {
      itemStatus = item.status;
    }
    if ("message" in item && typeof item.message === "string") itemMessage = item.message;
    if ("detail" in item && typeof item.detail === "string") itemDetail = item.detail;
    checks.push({
      id: `self-check.${itemId}`,
      status: itemStatus,
      message: itemMessage,
      ...(itemDetail ? { detail: itemDetail } : {})
    });
  }
}

export async function checkAgentPlugin(
  plugin: ResolvedAgentPlugin,
  options: PluginSelfCheckOptions
): Promise<PluginHealthReport> {
  const checks: PluginHealthCheck[] = [];
  const manifest = plugin.manifest;
  const baseHooks: ResolvedAgentPlugin["hooks"] = plugin["hooks"] ?? {};
  const hooks = compileDeclarativeRuntime(manifest, baseHooks);
  const env = options.env ?? process.env;
  const log = (message: string): void => options.log?.(message);
  const dir = plugin.dir ?? (plugin.externalSourcePath ? path.dirname(plugin.externalSourcePath) : undefined);

  // 1. Manifest integrity
  try {
    validateAgentPluginManifest(manifest);
    if (plugin.source === "external") {
      if (!dir) {
        checks.push({ id: "manifest", status: "error", message: "External plugin has no directory path" });
      } else {
        const sidecarPath = path.join(dir, "manifest.json");
        if (!fs.existsSync(sidecarPath)) {
          checks.push({ id: "manifest", status: "error", message: `Missing manifest.json sidecar: ${sidecarPath}` });
        } else {
          const sidecar = validateAgentPluginManifest(JSON.parse(fs.readFileSync(sidecarPath, "utf8")), sidecarPath);
          if (JSON.stringify(sidecar) !== JSON.stringify(manifest)) {
            checks.push({
              id: "manifest",
              status: "error",
              message: "manifest.json sidecar differs from the manifest exported by the plugin entry"
            });
          } else {
            checks.push({ id: "manifest", status: "ok", message: "External manifest and code entry agree" });
          }
        }
        if (plugin.externalSourcePath) {
          if (fs.existsSync(plugin.externalSourcePath)) {
            checks.push({ id: "entry", status: "ok", message: `Entry: ${path.relative(dir, plugin.externalSourcePath)}` });
          } else {
            checks.push({ id: "entry", status: "error", message: `Entry file missing: ${plugin.externalSourcePath}` });
          }
        }
        if (plugin.contentHash && fs.existsSync(dir)) {
          try {
            const currentHash = hashPluginDirectory(dir);
            if (currentHash === plugin.contentHash) {
              checks.push({ id: "content", status: "ok", message: "Files match the loaded content hash" });
            } else {
              checks.push({
                id: "content",
                status: "warn",
                message: "Plugin files changed on disk since load; reload the panel to apply changes"
              });
            }
          } catch (error) {
            checks.push({ id: "content", status: "warn", message: `Unable to hash plugin directory: ${errorMessage(error)}` });
          }
        }
        const icon = manifest.icon;
        if (icon && icon.kind === "color" && icon.file) {
          const iconPath = path.join(dir, "assets", icon.file);
          if (!fs.existsSync(iconPath)) {
            checks.push({ id: "icon", status: "warn", message: `Icon asset not found: ${path.join("assets", icon.file)}` });
          }
        }
      }
    } else {
      checks.push({ id: "manifest", status: "ok", message: "Built-in manifest valid (apiVersion 1)" });
    }
  } catch (error) {
    checks.push({ id: "manifest", status: "error", message: `Manifest validation failed: ${errorMessage(error)}` });
  }

  // 2. Hook wiring for declared capabilities
  const missing: string[] = [];
  const caps = manifest.capabilities;
  const builtinSyncWithoutHook = plugin.source === "builtin" && caps.sync && typeof hooks.sync !== "function";
  const builtinNewSessionWithoutHook =
    plugin.source === "builtin" &&
    caps.newSession &&
    typeof hooks.cli?.buildNewSessionCommand !== "function" &&
    Boolean(manifest.newSessionActionId);
  if (caps.sync && !builtinSyncWithoutHook && typeof hooks.sync !== "function") missing.push("sync hook");
  if (caps.resume && !manifest.cli?.resumeUnsupportedMessage && typeof hooks.cli?.buildResumeCommand !== "function") {
    missing.push("cli.buildResumeCommand");
  }
  if (caps.newSession && !builtinNewSessionWithoutHook && typeof hooks.cli?.buildNewSessionCommand !== "function") {
    missing.push("cli.buildNewSessionCommand");
  }
  if (caps.handoffCli && typeof hooks.cli?.buildHandoffCommand !== "function") {
    missing.push("cli.buildHandoffCommand");
  }
  if (caps.handoffAcp) {
    if (!manifest.acp) missing.push("acp manifest block");
    else if (!manifest.acp.supportsHandoff) {
      checks.push({
        id: "hooks",
        status: "warn",
        message: "handoffAcp capability is declared but acp.supportsHandoff is false"
      });
    }
  }
  if (missing.length > 0) {
    checks.push({ id: "hooks", status: "error", message: `Missing handlers: ${missing.join(", ")}` });
  } else if (!checks.some((c) => c.id === "hooks")) {
    const present: string[] = [];
    if (typeof hooks.sync === "function") present.push("sync");
    else if (builtinSyncWithoutHook) present.push("sync (built-in loader)");
    if (typeof hooks.cli?.buildResumeCommand === "function") present.push("resume");
    if (typeof hooks.cli?.buildNewSessionCommand === "function") present.push("new");
    else if (builtinNewSessionWithoutHook) present.push("new (built-in handler)");
    if (typeof hooks.cli?.buildHandoffCommand === "function") present.push("handoff");
    if (manifest.acp) present.push("acp");
    checks.push({ id: "hooks", status: "ok", message: present.length > 0 ? `Hooks: ${present.join(", ")}` : "No hooks required" });
  }
  if (manifest.cli?.resumeUnsupportedMessage) {
    checks.push({ id: "resume", status: "skipped", message: manifest.cli.resumeUnsupportedMessage });
  }

  // 3. Home directory
  let homePath: string | undefined;
  if (manifest.home) {
    try {
      homePath = options.resolveHome?.(plugin);
    } catch (error) {
      checks.push({ id: "home", status: "error", message: `Failed to resolve home: ${errorMessage(error)}` });
    }
    if (!homePath && manifest.home) {
      const envValue = manifest.home.envVar ? env[manifest.home.envVar] : undefined;
      homePath = envValue || manifest.home.defaultPath || undefined;
      if (homePath) homePath = expandHomeValue(homePath);
    }
    if (!homePath) {
      checks.push({ id: "home", status: "warn", message: "Home directory could not be resolved" });
    } else if (fs.existsSync(homePath) && fs.statSync(homePath).isDirectory()) {
      checks.push({ id: "home", status: "ok", message: `Home: ${homePath}` });
    } else {
      checks.push({ id: "home", status: "warn", message: `Home directory not found: ${homePath}` });
    }
  }

  // 4. Executables (ACP + CLI)
  if (manifest.acp?.launch?.command) {
    checkExecutable("acp", manifest.acp.launch.command, acpEnvFor(manifest, env), checks);
  }
  const smokeProject = options.projectPathForSmoke ?? process.cwd();
  if (caps.newSession && typeof hooks.cli?.buildNewSessionCommand === "function") {
    try {
      const command = hooks.cli.buildNewSessionCommand(smokeProject);
      checkExecutable("cli", command, env, checks);
    } catch (error) {
      checks.push({ id: "cli", status: "error", message: `Failed to build new session command: ${errorMessage(error)}` });
    }
  }
  if (caps.resume && !manifest.cli?.resumeUnsupportedMessage && typeof hooks.cli?.buildResumeCommand === "function") {
    try {
      const command = hooks.cli.buildResumeCommand({ id: "self-check", projectPath: smokeProject });
      if (!command.trim()) {
        checks.push({ id: "resume-command", status: "warn", message: "Resume command is empty" });
      }
    } catch (error) {
      checks.push({ id: "resume-command", status: "error", message: `Failed to build resume command: ${errorMessage(error)}` });
    }
  }

  // 5. Read-only smoke: sync + preview
  const runSmoke = options.runSmoke !== false;
  if (builtinSyncWithoutHook) {
    checks.push({
      id: "sync",
      status: "skipped",
      message: "Sync smoke test skipped: built-in provider uses the internal loader"
    });
  } else if (caps.sync && typeof hooks.sync === "function") {
    if (!runSmoke) {
      checks.push({ id: "sync", status: "skipped", message: "Sync smoke test disabled" });
    } else if (!homePath) {
      checks.push({ id: "sync", status: "skipped", message: "Sync smoke test skipped: no home directory" });
    } else if (!fs.existsSync(homePath)) {
      checks.push({ id: "sync", status: "skipped", message: "Sync smoke test skipped: home directory missing" });
    } else {
      try {
        const syncResult = await hooks.sync({
          homePath,
          panelHome: options.panelHome,
          options: options.optionsFor?.(plugin) ?? {},
          knownAcpSessionIds: new Set()
        });
        if (!syncResult || typeof syncResult !== "object" || !Array.isArray(syncResult.sessions)) {
          checks.push({ id: "sync", status: "error", message: "Sync returned an invalid result (missing sessions array)" });
        } else if (syncResult.failed) {
          checks.push({
            id: "sync",
            status: "error",
            message: `Sync reported failure${syncResult.warning ? `: ${syncResult.warning}` : ""}`
          });
        } else if (syncResult.missingHome) {
          checks.push({ id: "sync", status: "warn", message: "Sync reported missing home directory" });
        } else if (syncResult.warning) {
          checks.push({
            id: "sync",
            status: "warn",
            message: `Sync OK: ${syncResult.sessions.length} session(s), with warning: ${syncResult.warning}`
          });
        } else {
          const badSessions: string[] = [];
          for (const session of syncResult.sessions) {
            const problems = validateSessionShape(session);
            if (problems.length === 0) continue;
            let sessionId = "?";
            if (session && typeof session === "object" && "id" in session && typeof session.id === "string") {
              sessionId = session.id;
            }
            badSessions.push(`${sessionId}: ${problems.join(", ")}`);
          }
          if (badSessions.length > 0) {
            checks.push({
              id: "sync",
              status: "error",
              message: `Sync returned ${badSessions.length} malformed session(s)`,
              detail: badSessions.slice(0, 5).join("\n")
            });
          } else {
            checks.push({ id: "sync", status: "ok", message: `Sync OK: ${syncResult.sessions.length} session(s)` });
          }

          if (syncResult.sessions.length > 0) {
            const latest = [...syncResult.sessions].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
            let refs: AgentSearchTurnRefs | undefined;
            if (latest.transcriptRefs) {
              try {
                refs = JSON.parse(latest.transcriptRefs) as AgentSearchTurnRefs;
              } catch {
                refs = undefined;
              }
            }
            if (typeof hooks.search?.loadTurns === "function") {
              try {
                const turns = await hooks.search.loadTurns({
                  sessionId: latest.id,
                  panelHome: options.panelHome,
                  homePath,
                  refs
                });
                if (!Array.isArray(turns)) {
                  checks.push({ id: "preview", status: "error", message: "loadTurns returned a non-array value" });
                } else {
                  const badTurn = turns.find((turn) => validateTurnShape(turn) !== undefined);
                  if (badTurn !== undefined) {
                    checks.push({
                      id: "preview",
                      status: "error",
                      message: `Malformed turn: ${validateTurnShape(badTurn)}`
                    });
                  } else if (turns.length === 0) {
                    checks.push({
                      id: "preview",
                      status: "warn",
                      message: `Preview loaded 0 turns from latest session ${latest.id}`
                    });
                  } else {
                    checks.push({
                      id: "preview",
                      status: "ok",
                      message: `Preview OK: ${turns.length} turn(s) from latest session ${latest.id}`
                    });
                  }
                }
              } catch (error) {
                checks.push({ id: "preview", status: "error", message: `Turn preview failed: ${errorMessage(error)}` });
              }
            } else if (manifest.turnSchema && refs?.kind === "jsonl" && Array.isArray(refs.paths) && refs.paths.length > 0) {
              try {
                const turns = await extractJsonlFilesTurns(refs.paths, manifest.turnSchema);
                if (turns.length === 0) {
                  checks.push({
                    id: "preview",
                    status: "warn",
                    message: `Preview parsed 0 turns from latest session ${latest.id}`
                  });
                } else {
                  checks.push({
                    id: "preview",
                    status: "ok",
                    message: `Preview OK: ${turns.length} turn(s) from latest session ${latest.id}`
                  });
                }
              } catch (error) {
                checks.push({ id: "preview", status: "error", message: `Turn preview failed: ${errorMessage(error)}` });
              }
            } else {
              checks.push({ id: "preview", status: "skipped", message: "Preview smoke test skipped (no parser applicable)" });
            }
          }
        }
      } catch (error) {
        checks.push({ id: "sync", status: "error", message: `Sync failed: ${errorMessage(error)}` });
      }
    }
  } else if (caps.preview && typeof hooks.search?.loadTurns !== "function" && !manifest.turnSchema) {
    checks.push({ id: "preview", status: "skipped", message: "No preview parser configured" });
  }

  // 6. Optional plugin-provided checks
  if (typeof hooks.selfCheck === "function") {
    try {
      const ctx: AgentPluginSelfCheckContext = {
        pluginHome: homePath,
        panelHome: options.panelHome,
        homeExists: Boolean(homePath && fs.existsSync(homePath))
      };
      const result = await hooks.selfCheck(ctx);
      pushCustomSelfChecks(result, checks);
    } catch (error) {
      checks.push({ id: "self-check", status: "error", message: `selfCheck hook failed: ${errorMessage(error)}` });
    }
  }

  const status: PluginHealthReport["status"] = checks.some((c) => c.status === "error")
    ? "error"
    : checks.some((c) => c.status === "warn")
      ? "warn"
      : "ok";
  const report: PluginHealthReport = {
    id: manifest.id,
    label: manifest.label,
    version: manifest.version,
    source: plugin.source === "external" ? "external" : "builtin",
    status,
    checks
  };
  log(
    `[${manifest.id}] ${status.toUpperCase()}: ` +
      checks.map((check) => `${check.id}=${check.status} (${check.message})`).join("; ")
  );
  return report;
}

export async function checkAgentPlugins(
  plugins: readonly ResolvedAgentPlugin[],
  options: PluginSelfCheckOptions
): Promise<PluginHealthReport[]> {
  const reports: PluginHealthReport[] = [];
  for (const plugin of plugins) {
    reports.push(await checkAgentPlugin(plugin, options));
  }
  return reports;
}
