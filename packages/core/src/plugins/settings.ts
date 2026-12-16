import { expandHome } from "../pathUtils";
import type { ProviderRegistry } from "../providers/registry";
import type {
  AgentHomeSpec,
  AgentPluginManifest,
  AgentSettingDef,
  AgentSettingValue
} from "../providers/types";

export const RESERVED_PLUGIN_SETTING_KEYS = new Set([
  "panelHome",
  "llm",
  "embedding",
  "chatLlm",
  "report",
  "agentHomes",
  "projectMenu",
  "sessionMenu",
  "catalog",
  "catalogDbPath",
  "uiLanguage",
  "nestProjectsByDirectory",
  "editorNewSessionProvider",
  "terminalMode"
]);

export type ResolvedPluginSettingValue = AgentSettingValue;

export interface ResolvedPluginSettings {
  /** providerId -> resolved home path */
  homes: Record<string, string>;
  /** providerId -> true when user explicitly configured a non-default home */
  configuredHomes: Record<string, boolean>;
  /** providerId -> optionKey -> normalized value */
  options: Record<string, Record<string, ResolvedPluginSettingValue>>;
}

export interface ResolvePluginSettingsOptions {
  /** providerId -> optionKey -> override used when raw setting is absent */
  providerDefaults?: Record<string, Record<string, ResolvedPluginSettingValue>>;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

export function getPluginHomeSettingKey(manifest: Pick<AgentPluginManifest, "id" | "home">): string | undefined {
  return manifest.home ? manifest.home.settingKey || `${manifest.id}Home` : undefined;
}

export function getPluginSettingPhysicalKey(def: Pick<AgentSettingDef, "key" | "settingKey">): string {
  return def.settingKey ?? def.key;
}

export function getPluginPhysicalSettingKeys(manifest: AgentPluginManifest): string[] {
  const keys: string[] = [];
  const homeKey = getPluginHomeSettingKey(manifest);
  if (homeKey) {
    keys.push(homeKey);
  }
  for (const def of manifest.settings ?? []) {
    keys.push(getPluginSettingPhysicalKey(def));
  }
  return keys;
}

function settingTypeOf(def: AgentSettingDef) {
  if (def.type) {
    return def.type;
  }
  if (typeof def.defaultValue === "boolean") {
    return "boolean" as const;
  }
  if (typeof def.defaultValue === "number") {
    return "number" as const;
  }
  if (Array.isArray(def.defaultValue)) {
    return "stringArray" as const;
  }
  return "string" as const;
}

export function normalizePluginSettingValue(
  def: AgentSettingDef,
  raw: unknown
): ResolvedPluginSettingValue {
  if (raw === undefined || raw === null) {
    return def.defaultValue;
  }
  const type = settingTypeOf(def);
  if (type === "boolean") {
    if (typeof raw === "boolean") {
      return raw;
    }
    if (raw === "true") {
      return true;
    }
    if (raw === "false") {
      return false;
    }
    return def.defaultValue;
  }
  if (type === "number") {
    const parsed = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(parsed)) {
      return def.defaultValue;
    }
    let clamped = parsed;
    if (def.minimum !== undefined) {
      clamped = Math.max(def.minimum, clamped);
    }
    if (def.maximum !== undefined) {
      clamped = Math.min(def.maximum, clamped);
    }
    return clamped;
  }
  if (type === "stringArray") {
    return isStringArray(raw) ? [...raw] : def.defaultValue;
  }
  if (type === "enum") {
    const text = String(raw).trim();
    if (def.enum?.includes(text)) {
      return text;
    }
    return def.defaultValue;
  }
  return typeof raw === "string" ? raw : String(raw);
}

function homeIsConfigured(home: AgentHomeSpec, raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return false;
  }
  const shownDefault = home.settingDefault ?? home.defaultPath;
  if (shownDefault === "") {
    return true;
  }
  return expandHome(trimmed) !== expandHome(shownDefault);
}

export function resolvePluginSettings(
  registry: ProviderRegistry,
  readRaw: (settingKey: string) => unknown,
  options?: ResolvePluginSettingsOptions
): ResolvedPluginSettings {
  const homes: Record<string, string> = {};
  const configuredHomes: Record<string, boolean> = {};
  const resolvedOptions: Record<string, Record<string, ResolvedPluginSettingValue>> = {};

  for (const plugin of registry.all()) {
    const { manifest } = plugin;
    if (manifest.home) {
      const key = getPluginHomeSettingKey(manifest)!;
      const rawValue = readRaw(key);
      const raw = typeof rawValue === "string" ? rawValue.trim() : "";
      const resolved = registry.resolveHome(manifest.id, raw || undefined);
      if (resolved) {
        homes[manifest.id] = resolved;
      }
      configuredHomes[manifest.id] = homeIsConfigured(manifest.home, raw);
    }

    const defs = manifest.settings ?? [];
    if (defs.length > 0) {
      const providerOptions: Record<string, ResolvedPluginSettingValue> = {};
      const providerDefaults = options?.providerDefaults?.[manifest.id];
      for (const def of defs) {
        const physicalKey = getPluginSettingPhysicalKey(def);
        const raw = readRaw(physicalKey);
        const fallback =
          raw === undefined && providerDefaults && def.key in providerDefaults
            ? providerDefaults[def.key]
            : def.defaultValue;
        providerOptions[def.key] = normalizePluginSettingValue(
          { ...def, defaultValue: fallback },
          raw
        );
      }
      resolvedOptions[manifest.id] = providerOptions;
    }
  }

  return { homes, configuredHomes, options: resolvedOptions };
}
