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

const HookGroupSchema = z.object({ hooks: z.array(z.unknown()) }).passthrough();
const HookCommandEntrySchema = z.object({ type: z.literal("command"), command: z.string() }).passthrough();
const PersistedHookClientSchema = z.object({
  providerId: z.string().min(1),
  id: z.string().min(1),
  label: z.string().optional(),
  configPath: z.string().min(1),
  detectPaths: z.array(z.string()).optional(),
  format: z.literal("json-claude-settings"),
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

  if (!env.panelHome) {
    return live;
  }
  const liveProviderIds = new Set(live.map((client) => client.providerId));
  const persisted = readPersistedHookClientRecords(env.panelHome)
    .filter((record) => !liveProviderIds.has(record.providerId))
    .map((record) => ({ ...record, persisted: true }));
  return [...live, ...persisted];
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

function assertSupportedHookFormat(def: HookClientDefinition): void {
  const format: string = def.format;
  if (format !== "json-claude-settings") {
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
  try {
    return {
      registered: hasRecallHook(parseJsonObjectSafe(raw, def.configPath), def.event),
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
  const existingRaw = readOptionalFile(def.configPath) ?? "";
  const root = parseJsonObjectSafe(existingRaw, def.configPath);
  stripRecallHookGroups(root, def.configPath, def.event);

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
  groups.push({
    hooks: [
      {
        type: "command",
        command: buildRecallHookCommand(spec)
      }
    ]
  });
  hooks[def.event] = groups;
  fs.writeFileSync(def.configPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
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
    const root = parseJsonObjectSafe(existingRaw, def.configPath);
    if (stripRecallHookGroups(root, def.configPath, def.event)) {
      fs.writeFileSync(def.configPath, `${JSON.stringify(root, null, 2)}\n`, "utf8");
      removed = true;
    }
  }
  const persistedRemoved = options.panelHome
    ? forgetPersistedHookClientRecord(options.panelHome, def)
    : false;
  return removed || persistedRemoved;
}
