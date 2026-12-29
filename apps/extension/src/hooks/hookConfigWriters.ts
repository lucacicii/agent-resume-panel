import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { providerRegistry, type AgentHookConfigFormat } from "@agent-resume/core/extension";

export interface HookLaunchSpec {
  command: string;
  args: string[];
}

export interface HookClientDefinition {
  id: string;
  providerId: string;
  label: string;
  configPath: string;
  detectPaths: string[];
  format: AgentHookConfigFormat;
  event: string;
  /** True when the defining plugin is not loaded and the client comes from persisted registration data. */
  persisted?: boolean;
}

export interface DetectedHookClient extends HookClientDefinition {
  installed: boolean;
  registered: boolean;
  /** True when the client's config file exists but cannot be parsed as the expected hook config. */
  configInvalid?: boolean;
}

export interface HookDetectEnvironment {
  homeDir?: string;
  platform?: NodeJS.Platform;
  xdgConfigHome?: string;
  appDataDir?: string;
  panelHome?: string;
}

export interface HookConfigWriteOptions {
  panelHome?: string;
}

interface PersistedHookClientRecord {
  providerId: string;
  id: string;
  label: string;
  configPath: string;
  detectPaths: string[];
  format: AgentHookConfigFormat;
  event: string;
}

export const RECALL_HOOK_MARKER = "--agent-resume-hook";
const PERSISTED_HOOK_CLIENTS_FILENAME = "hook-clients.json";
const AGY_HOOK_NAME = "agent-resume-recall";
const HOOK_CONFIG_FORMATS = [
  "json-claude-settings",
  "json-mcode-hooks",
  "json-agy-hooks",
  "json-alma-hooks",
  "pi-extension",
  "opencode-plugin"
] as const;

const HookGroupSchema = z.object({ hooks: z.array(z.unknown()) }).passthrough();
const HookCommandEntrySchema = z.object({ type: z.literal("command"), command: z.string() }).passthrough();
const PersistedHookClientSchema = z.object({
  providerId: z.string().min(1),
  id: z.string().min(1),
  label: z.string().optional(),
  configPath: z.string().min(1),
  detectPaths: z.array(z.string()).optional(),
  format: z.enum(HOOK_CONFIG_FORMATS),
  event: z.string().min(1)
});
const PersistedHookStoreSchema = z.object({
  version: z.number().optional(),
  clients: z.record(z.string(), z.unknown())
});

function readPersistedHookClientRecords(panelHome?: string): PersistedHookClientRecord[] {
  if (!panelHome) {
    return [];
  }
  const raw = readOptionalFile(path.join(panelHome, PERSISTED_HOOK_CLIENTS_FILENAME));
  if (!raw) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  const store = PersistedHookStoreSchema.safeParse(parsed);
  if (!store.success) {
    return [];
  }
  const records: PersistedHookClientRecord[] = [];
  for (const value of Object.values(store.data.clients)) {
    const record = PersistedHookClientSchema.safeParse(value);
    if (!record.success) continue;
    const detectPaths = record.data.detectPaths ?? [];
    records.push({
      providerId: record.data.providerId,
      id: record.data.id,
      label: record.data.label || record.data.id,
      configPath: record.data.configPath,
      detectPaths: detectPaths.length > 0 ? detectPaths : [record.data.configPath],
      format: record.data.format,
      event: record.data.event
    });
  }
  return records;
}

function writePersistedHookClientRecords(panelHome: string, records: PersistedHookClientRecord[]): void {
  const filePath = path.join(panelHome, PERSISTED_HOOK_CLIENTS_FILENAME);
  if (records.length === 0) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    return;
  }
  const clients: Record<string, PersistedHookClientRecord> = {};
  for (const record of records) {
    clients[record.providerId] = record;
  }
  fs.mkdirSync(panelHome, { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify({ version: 1, clients }, null, 2)}\n`, "utf8");
}

function persistHookClientRecord(panelHome: string, def: HookClientDefinition): void {
  const records = readPersistedHookClientRecords(panelHome).filter(
    (record) => record.providerId !== def.providerId
  );
  records.push({
    providerId: def.providerId,
    id: def.id,
    label: def.label,
    configPath: def.configPath,
    detectPaths: def.detectPaths,
    format: def.format,
    event: def.event
  });
  writePersistedHookClientRecords(panelHome, records);
}

function forgetPersistedHookClientRecord(panelHome: string, def: HookClientDefinition): boolean {
  const before = readPersistedHookClientRecords(panelHome);
  const after = before.filter((record) => record.providerId !== def.providerId);
  if (after.length === before.length) {
    return false;
  }
  writePersistedHookClientRecords(panelHome, after);
  return true;
}

export function getHookClientDefinitions(env: HookDetectEnvironment = {}): HookClientDefinition[] {
  const homeDir = env.homeDir || os.homedir();
  const platform = env.platform || process.platform;
  const live = providerRegistry
    .hookPlugins()
    .flatMap((plugin, index) => {
      const hook = plugin.manifest.hook!;
      const resolved = plugin.hooks.hook?.resolvePaths?.({
        homeDir,
        platform,
        xdgConfigHome: env.xdgConfigHome,
        appDataDir: env.appDataDir
      });
      if (!resolved) return [];
      const client: HookClientDefinition = {
        id: hook.clientId ?? plugin.manifest.id,
        providerId: plugin.manifest.id,
        label: hook.label,
        configPath: resolved.configPath,
        detectPaths: resolved.detectPaths,
        format: hook.format,
        event: hook.event
      };
      return [{ order: hook.order ?? Number.MAX_SAFE_INTEGER, index, client }];
    })
    .sort((a, b) => a.order - b.order || a.index - b.index)
    .map((entry) => entry.client);

  const builtInClients: HookClientDefinition[] = [
    ...live,
    {
      id: "gemini",
      providerId: "gemini",
      label: "Gemini CLI",
      configPath: path.join(homeDir, ".gemini", "settings.json"),
      detectPaths: [path.join(homeDir, ".gemini", "settings.json")],
      format: "json-claude-settings",
      event: "BeforeAgent"
    }
  ];

  if (!env.panelHome) {
    return builtInClients;
  }
  const liveProviderIds = new Set(builtInClients.map((client) => client.providerId));
  const persisted = readPersistedHookClientRecords(env.panelHome)
    .filter((record) => !liveProviderIds.has(record.providerId))
    .map((record) => ({ ...record, persisted: true }));
  return [...builtInClients, ...persisted];
}

function readOptionalFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function parseJsonObjectSafe(raw: string, filePath: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${filePath}: ${msg}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function commandHasMarker(value: unknown): boolean {
  return typeof value === "string" && value.includes(RECALL_HOOK_MARKER);
}

function isOurHookEntry(entry: unknown): boolean {
  const parsed = HookCommandEntrySchema.safeParse(entry);
  return parsed.success && commandHasMarker(parsed.data.command);
}

function hookGroupHasMarker(group: unknown): boolean {
  const parsed = HookGroupSchema.safeParse(group);
  return parsed.success && parsed.data.hooks.some(isOurHookEntry);
}

function hasRecallHook(root: Record<string, unknown>, event: string): boolean {
  const hooks = root.hooks;
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
    return false;
  }
  const groups = (hooks as Record<string, unknown>)[event];
  return Array.isArray(groups) && groups.some(hookGroupHasMarker);
}

function stripRecallHookGroups(root: Record<string, unknown>, filePath: string, event: string): boolean {
  if (root.hooks === undefined) {
    return false;
  }
  if (typeof root.hooks !== "object" || root.hooks === null || Array.isArray(root.hooks)) {
    throw new Error(`Expected "hooks" to be a JSON object in ${filePath}`);
  }
  const hooks = root.hooks as Record<string, unknown>;
  const groups = hooks[event];
  if (groups === undefined) {
    return false;
  }
  const parsedGroups = z.array(z.unknown()).safeParse(groups);
  if (!parsedGroups.success) {
    throw new Error(`Expected "hooks.${event}" to be an array in ${filePath}`);
  }

  let removed = 0;
  const nextGroups: unknown[] = [];
  for (const group of parsedGroups.data) {
    const parsedGroup = HookGroupSchema.safeParse(group);
    if (!parsedGroup.success) {
      nextGroups.push(group);
      continue;
    }
    const originalHooks = parsedGroup.data.hooks;
    const remaining = originalHooks.filter((entry) => {
      const isOurs = isOurHookEntry(entry);
      if (isOurs) removed += 1;
      return !isOurs;
    });
    if (remaining.length > 0) {
      nextGroups.push(remaining.length === originalHooks.length ? group : { ...parsedGroup.data, hooks: remaining });
    }
  }
  if (removed === 0) {
    return false;
  }
  if (nextGroups.length > 0) {
    hooks[event] = nextGroups;
  } else {
    delete hooks[event];
  }
  if (Object.keys(hooks).length === 0) {
    delete root.hooks;
  }
  return true;
}

function hasAgyRecallHook(root: Record<string, unknown>, event: string): boolean {
  const section = root[AGY_HOOK_NAME];
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    return false;
  }
  const handlers = (section as Record<string, unknown>)[event];
  return Array.isArray(handlers) && handlers.some(isOurHookEntry);
}

function stripAgyRecallHookHandlers(root: Record<string, unknown>, filePath: string, event: string): boolean {
  const section = root[AGY_HOOK_NAME];
  if (section === undefined) {
    return false;
  }
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    throw new Error(`Expected "${AGY_HOOK_NAME}" to be a JSON object in ${filePath}`);
  }
  const sectionObj = section as Record<string, unknown>;
  const handlers = sectionObj[event];
  if (handlers === undefined) {
    return false;
  }
  if (!Array.isArray(handlers)) {
    throw new Error(`Expected "${AGY_HOOK_NAME}.${event}" to be an array in ${filePath}`);
  }
  const remaining = handlers.filter((entry) => !isOurHookEntry(entry));
  if (remaining.length === handlers.length) {
    return false;
  }
  if (remaining.length > 0) {
    sectionObj[event] = remaining;
  } else {
    delete sectionObj[event];
  }
  if (Object.keys(sectionObj).length === 0) {
    delete root[AGY_HOOK_NAME];
  }
  return true;
}

function normalizePiExtensionHookArgs(args: string[]): string[] {
  const next: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--hook-format" || arg === "--hook-event") {
      i += 1;
      continue;
    }
    if (arg.startsWith("--hook-format=") || arg.startsWith("--hook-event=")) {
      continue;
    }
    next.push(arg);
  }
  next.push("--hook-format", "json-claude-settings", "--hook-event", "UserPromptSubmit");
  if (!next.includes(RECALL_HOOK_MARKER)) {
    next.push(RECALL_HOOK_MARKER);
  }
  return next;
}

function isManagedScriptFormat(format: AgentHookConfigFormat): boolean {
  return format === "pi-extension" || format === "opencode-plugin";
}

function buildSubprocessRunHookLines(spec: HookLaunchSpec): string[] {
  const args = normalizePiExtensionHookArgs(spec.args);
  return [
    `const HOOK_COMMAND = ${JSON.stringify(spec.command)};`,
    `const HOOK_ARGS = ${JSON.stringify(args)};`,
    ``,
    `function runHook(payload) {`,
    `  return new Promise((resolve) => {`,
    `    let settled = false;`,
    `    const done = (value) => {`,
    `      if (settled) return;`,
    `      settled = true;`,
    `      resolve(value);`,
    `    };`,
    `    try {`,
    `      const child = execFile(`,
    `        HOOK_COMMAND,`,
    `        HOOK_ARGS,`,
    `        { timeout: 2000, maxBuffer: 1024 * 1024, windowsHide: true },`,
    `        (err, stdout) => {`,
    `          if (err || !stdout || !stdout.trim()) return done(undefined);`,
    `          try {`,
    `            const parsed = JSON.parse(stdout);`,
    `            const text = parsed?.hookSpecificOutput?.additionalContext;`,
    `            done(typeof text === "string" && text.trim() ? text : undefined);`,
    `          } catch {`,
    `            done(undefined);`,
    `          }`,
    `        }`,
    `      );`,
    `      child.on("error", () => done(undefined));`,
    `      child.stdin?.end(JSON.stringify(payload));`,
    `    } catch {`,
    `      done(undefined);`,
    `    }`,
    `  });`,
    `}`
  ];
}

function buildPiExtensionSource(def: HookClientDefinition, spec: HookLaunchSpec): string {
  const guardNested =
    def.providerId === "omp" ? `  if (process.env.OMPCODE === "1") return;\n` : "";
  return [
    `// Agent Resume proactive recall extension (${RECALL_HOOK_MARKER})`,
    `// Managed file: re-registering overwrites it. Add your own extensions beside it.`,
    `// @ts-nocheck`,
    `import { execFile } from "node:child_process";`,
    ``,
    ...buildSubprocessRunHookLines(spec),
    ``,
    `export default function agentResumeRecall(pi) {`,
    guardNested + `  if (!pi || typeof pi.on !== "function") return;`,
    `  pi.on("before_agent_start", async (event, ctx) => {`,
    `    if (event?.messageType && event.messageType !== "user") return;`,
    `    const prompt = typeof event?.prompt === "string" ? event.prompt : "";`,
    `    if (!prompt.trim()) return;`,
    `    const sessionId = ctx?.sessionManager?.getSessionId?.();`,
    `    const cwd = ctx?.cwd || process.cwd();`,
    `    const additionalContext = await runHook({`,
    `      hook_event_name: "UserPromptSubmit",`,
    `      prompt,`,
    `      cwd,`,
    `      ...(typeof sessionId === "string" && sessionId.trim() ? { session_id: sessionId.trim() } : {})`,
    `    });`,
    `    if (!additionalContext) return;`,
    `    return {`,
    `      message: {`,
    `        customType: "agent-resume-recall",`,
    `        content: additionalContext,`,
    `        display: false`,
    `      }`,
    `    };`,
    `  });`,
    `}`,
    ``
  ].join("\n");
}

function buildOpenCodePluginSource(spec: HookLaunchSpec): string {
  return [
    `// Agent Resume proactive recall plugin for OpenCode (${RECALL_HOOK_MARKER})`,
    `// Managed file: re-registering overwrites it. Add your own plugins beside it.`,
    `import { execFile } from "node:child_process";`,
    `import { randomBytes } from "node:crypto";`,
    ``,
    ...buildSubprocessRunHookLines(spec),
    ``,
    `function nextPartId() {`,
    `  const hex = Date.now().toString(16).padStart(12, "0");`,
    `  const rand = randomBytes(7).toString("hex");`,
    `  return "prt_" + hex + rand;`,
    `}`,
    ``,
    `export default {`,
    `  id: "agent-resume-recall",`,
    `  server: async (ctx) => ({`,
    `    "chat.message": async (input, output) => {`,
    `      const parts = Array.isArray(output?.parts) ? output.parts : null;`,
    `      if (!parts) return;`,
    `      if (parts.some((p) => typeof p?.text === "string" && p.text.includes("<agent-resume-recall>"))) return;`,
    `      const prompt = parts`,
    `        .filter((p) => p?.type === "text" && !p.synthetic && !p.ignored && typeof p.text === "string")`,
    `        .map((p) => p.text)`,
    `        .join("\\n")`,
    `        .trim();`,
    `      if (!prompt) return;`,
    `      const sessionID = output?.message?.sessionID || input?.sessionID;`,
    `      const messageID = output?.message?.id || input?.messageID;`,
    `      if (typeof sessionID !== "string" || !sessionID || typeof messageID !== "string" || !messageID) return;`,
    `      const cwd = ctx?.directory || ctx?.worktree || process.cwd();`,
    `      const additionalContext = await runHook({`,
    `        hook_event_name: "UserPromptSubmit",`,
    `        prompt,`,
    `        cwd,`,
    `        session_id: sessionID`,
    `      });`,
    `      if (!additionalContext) return;`,
    `      parts.push({`,
    `        id: nextPartId(),`,
    `        sessionID,`,
    `        messageID,`,
    `        type: "text",`,
    `        text: additionalContext,`,
    `        synthetic: true`,
    `      });`,
    `    }`,
    `  })`,
    `};`,
    ``
  ].join("\n");
}

function assertSupportedHookFormat(def: HookClientDefinition): void {
  const format: string = def.format;
  if (!(HOOK_CONFIG_FORMATS as readonly string[]).includes(format)) {
    throw new Error(`Unsupported hook format "${format}" in ${def.configPath}`);
  }
}

function quoteShellArg(arg: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    if (!/[\s"&|<>^()%!,;=]/u.test(arg)) {
      return arg;
    }
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  if (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(arg)) {
    return arg;
  }
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function buildRecallHookCommand(
  spec: HookLaunchSpec,
  platform: NodeJS.Platform = process.platform
): string {
  const parts = [spec.command, ...spec.args];
  if (!parts.includes(RECALL_HOOK_MARKER)) {
    parts.push(RECALL_HOOK_MARKER);
  }
  return parts.map((part) => quoteShellArg(part, platform)).join(" ");
}

function inspectHookClientConfig(def: HookClientDefinition): {
  registered: boolean;
  configInvalid: boolean;
} {
  const raw = readOptionalFile(def.configPath);
  if (raw === undefined) {
    return { registered: false, configInvalid: false };
  }
  if (isManagedScriptFormat(def.format)) {
    const isOurs = raw.includes(RECALL_HOOK_MARKER);
    return { registered: isOurs, configInvalid: !isOurs };
  }
  try {
    const root = parseJsonObjectSafe(raw, def.configPath);
    return {
      registered:
        def.format === "json-agy-hooks"
          ? hasAgyRecallHook(root, def.event)
          : hasRecallHook(root, def.event),
      configInvalid: false
    };
  } catch {
    return { registered: false, configInvalid: true };
  }
}

export function isHookClientRegistered(def: HookClientDefinition): boolean {
  return inspectHookClientConfig(def).registered;
}

export function detectHookClients(env: HookDetectEnvironment = {}): DetectedHookClient[] {
  return getHookClientDefinitions(env).map((def) => {
    const config = inspectHookClientConfig(def);
    return {
      ...def,
      installed: def.detectPaths.some((candidate) => fs.existsSync(candidate)),
      registered: config.registered,
      ...(config.configInvalid ? { configInvalid: true } : {})
    };
  });
}

export function upsertHookClientConfig(
  def: HookClientDefinition,
  spec: HookLaunchSpec,
  options: HookConfigWriteOptions = {}
): void {
  assertSupportedHookFormat(def);
  fs.mkdirSync(path.dirname(def.configPath), { recursive: true });
  if (isManagedScriptFormat(def.format)) {
    const existing = readOptionalFile(def.configPath);
    if (existing !== undefined && !existing.includes(RECALL_HOOK_MARKER)) {
      throw new Error(`Refusing to overwrite unmanaged extension file ${def.configPath}`);
    }
    const source =
      def.format === "opencode-plugin"
        ? buildOpenCodePluginSource(spec)
        : buildPiExtensionSource(def, spec);
    fs.writeFileSync(def.configPath, source, "utf8");
    if (options.panelHome) {
      persistHookClientRecord(options.panelHome, def);
    }
    return;
  }

  const existingRaw = readOptionalFile(def.configPath) ?? "";
  const root = parseJsonObjectSafe(existingRaw, def.configPath);
  const command = buildRecallHookCommand(spec);

  if (def.format === "json-agy-hooks") {
    stripAgyRecallHookHandlers(root, def.configPath, def.event);
    const sectionRaw = root[AGY_HOOK_NAME];
    const section =
      sectionRaw && typeof sectionRaw === "object" && !Array.isArray(sectionRaw)
        ? { ...(sectionRaw as Record<string, unknown>) }
        : {};
    const existingHandlers = section[def.event];
    if (existingHandlers !== undefined && !Array.isArray(existingHandlers)) {
      throw new Error(`Expected "${AGY_HOOK_NAME}.${def.event}" to be an array in ${def.configPath}`);
    }
    const handlers = Array.isArray(existingHandlers) ? [...existingHandlers] : [];
    handlers.push({ type: "command", command, timeout: 10 });
    section[def.event] = handlers;
    root[AGY_HOOK_NAME] = section;
    fs.writeFileSync(def.configPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
    if (options.panelHome) {
      persistHookClientRecord(options.panelHome, def);
    }
    return;
  }

  stripRecallHookGroups(root, def.configPath, def.event);
  if (def.format === "json-mcode-hooks") {
    root.enabled = true;
  }
  if (root.hooks === undefined) {
    root.hooks = {};
  }
  if (typeof root.hooks !== "object" || root.hooks === null || Array.isArray(root.hooks)) {
    throw new Error(`Expected "hooks" to be a JSON object in ${def.configPath}`);
  }
  const hooks = root.hooks as Record<string, unknown>;
  const existingGroups = hooks[def.event];
  if (existingGroups !== undefined && !Array.isArray(existingGroups)) {
    throw new Error(`Expected "hooks.${def.event}" to be an array in ${def.configPath}`);
  }
  const groups = Array.isArray(existingGroups) ? [...existingGroups] : [];
  if (def.format === "json-alma-hooks") {
    groups.push({ matcher: ".*", hooks: [{ type: "command", command, timeout: 10000 }] });
  } else if (def.format === "json-mcode-hooks") {
    groups.push({
      hooks: [{ type: "command", name: "Agent Resume Recall", command, timeout: 5 }]
    });
  } else if (def.event === "BeforeAgent") {
    groups.push({ matcher: "*", hooks: [{ type: "command", command }] });
  } else {
    groups.push({ hooks: [{ type: "command", command }] });
  }
  hooks[def.event] = groups;
  fs.writeFileSync(def.configPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
  if (def.format === "json-mcode-hooks" && process.platform !== "win32") {
    fs.chmodSync(def.configPath, 0o600);
  }
  if (options.panelHome) {
    persistHookClientRecord(options.panelHome, def);
  }
}

export function removeHookClientConfig(
  def: HookClientDefinition,
  options: HookConfigWriteOptions = {}
): boolean {
  assertSupportedHookFormat(def);
  const existingRaw = readOptionalFile(def.configPath);
  let removed = false;
  if (existingRaw !== undefined) {
    if (isManagedScriptFormat(def.format)) {
      if (!existingRaw.includes(RECALL_HOOK_MARKER)) {
        throw new Error(`Refusing to remove unmanaged extension file ${def.configPath}`);
      }
      fs.rmSync(def.configPath, { force: true });
      removed = true;
    } else {
      const root = parseJsonObjectSafe(existingRaw, def.configPath);
      const changed =
        def.format === "json-agy-hooks"
          ? stripAgyRecallHookHandlers(root, def.configPath, def.event)
          : stripRecallHookGroups(root, def.configPath, def.event);
      if (changed) {
        fs.writeFileSync(def.configPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
        if (def.format === "json-mcode-hooks" && process.platform !== "win32") {
          fs.chmodSync(def.configPath, 0o600);
        }
        removed = true;
      }
    }
  }
  const persistedRemoved = options.panelHome
    ? forgetPersistedHookClientRecord(options.panelHome, def)
    : false;
  return removed || persistedRemoved;
}
