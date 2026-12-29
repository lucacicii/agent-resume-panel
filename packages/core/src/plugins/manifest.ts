import * as path from "node:path";
import type {
  AgentAliasRule,
  AgentCapabilities,
  AgentCliSpec,
  AgentHookConfigFormat,
  AgentIconSpec,
  AgentMcpConfigFormat,
  AgentPluginManifest,
  AgentSettingDef,
  AgentSettingType,
  AgentSettingValue,
  AgentTurnFormat,
  AgentTurnSchema
} from "../providers/types";

export const AGENT_PLUGIN_API_VERSION = 1;
export const AGENT_PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,40}$/;

const RESERVED_PLUGIN_IDS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "tostring",
  "valueof",
  "hasownproperty"
]);

const MCP_FORMATS = new Set<AgentMcpConfigFormat>([
  "json-mcpServers",
  "json-vscode-servers",
  "json-opencode",
  "toml-mcp_servers"
]);

const HOOK_FORMATS: Record<AgentHookConfigFormat, true> = {
  "json-claude-settings": true,
  "json-mcode-hooks": true,
  "json-agy-hooks": true,
  "json-alma-hooks": true,
  "pi-extension": true,
  "opencode-plugin": true
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function validateShellTemplate(
  template: string,
  allowedKeys: readonly string[],
  fieldName: string,
  source: string
): void {
  const allowed = new Set(allowedKeys);
  for (const match of template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
    const key = match[1];
    if (!allowed.has(key)) {
      throw new Error(
        `Unknown template placeholder "{${key}}" in ${fieldName} (${source}); allowed: ${allowedKeys.join(", ")}`
      );
    }
  }
}

function validatePathTemplate(
  template: string,
  fieldName: string,
  source: string
): void {
  const allowed = new Set(["homeDir", "xdgConfigHome", "appDataDir", "platform", "id"]);
  for (const match of template.matchAll(/\{([a-zA-Z0-9_]+(?::[A-Za-z0-9_]+)?)\}/g)) {
    const key = match[1];
    if (key.startsWith("env:") && key.slice(4).trim()) {
      continue;
    }
    if (!allowed.has(key)) {
      throw new Error(
        `Unknown path placeholder "{${key}}" in ${fieldName} (${source}); allowed: ${[...allowed].join(", ")}, env:<NAME>`
      );
    }
  }
}

export function validateSafeSubdir(subdir: string, source: string): string {
  const trimmed = subdir.trim() || ".";
  if (path.isAbsolute(trimmed)) {
    throw new Error(`Invalid sync.sessionsSubdir "${subdir}" in ${source}: must be relative.`);
  }
  const normalized = path.posix.normalize(trimmed.replaceAll("\\", "/"));
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`Invalid sync.sessionsSubdir "${subdir}" in ${source}: path traversal is not allowed.`);
  }
  return normalized;
}

export function validateSafePluginFile(file: string, source: string, fieldName = "icon.file"): string {
  const trimmed = file.trim();
  if (
    !trimmed ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.includes("\0")
  ) {
    throw new Error(`Invalid ${fieldName} "${file}" in ${source}: must be a plain filename.`);
  }
  return trimmed;
}

function normalizeAliases(
  raw: unknown,
  source: string
): AgentAliasRule[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid aliases in ${source}: expected an array.`);
  }
  const rules: AgentAliasRule[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      rules.push({ match: "includes", token: item.trim().toLowerCase() });
    } else if (isRecord(item)) {
      const match = item.match;
      const token = asString(item.token);
      if ((match !== "includes" && match !== "word") || !token) {
        throw new Error(`Invalid alias rule in ${source}.`);
      }
      rules.push({ match, token: token.toLowerCase() });
    } else {
      throw new Error(`Invalid alias rule in ${source}.`);
    }
  }
  return rules.length ? rules : undefined;
}

function normalizeIcon(raw: unknown, id: string, source: string): AgentIconSpec {
  if (raw !== undefined && !isRecord(raw)) {
    throw new Error(`Invalid icon in ${source}: expected an object.`);
  }
  const kindRaw = isRecord(raw) ? raw.kind : undefined;
  const kind = kindRaw === "themed" || kindRaw === "png" ? kindRaw : "color";
  const file = validateSafePluginFile(
    asString(isRecord(raw) ? raw.file : undefined) ?? `${id}.svg`,
    source
  );
  const codicon = asString(isRecord(raw) ? raw.codicon : undefined) ?? "terminal";
  return { kind, file, codicon };
}

function normalizeHome(raw: unknown, source: string): AgentPluginManifest["home"] {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new Error(`Invalid home in ${source}: expected an object.`);
  }
  const defaultPath = asString(raw.defaultPath);
  if (!defaultPath) {
    throw new Error(`Invalid home in ${source}: defaultPath must be a non-empty string.`);
  }
  const settingKey = asString(raw.settingKey) ?? "";
  const envVar = asString(raw.envVar);
  const settingDefault = typeof raw.settingDefault === "string" ? raw.settingDefault : undefined;
  return {
    settingKey,
    defaultPath,
    ...(settingDefault !== undefined ? { settingDefault } : {}),
    ...(envVar ? { envVar } : {}),
    ...(asString(raw.label) ? { label: asString(raw.label) } : {}),
    ...(asString(raw.description) ? { description: asString(raw.description) } : {}),
    ...(asString(raw.labelKey) ? { labelKey: asString(raw.labelKey) } : {}),
    ...(asString(raw.descriptionKey) ? { descriptionKey: asString(raw.descriptionKey) } : {})
  };
}

function normalizeSettings(raw: unknown, source: string): AgentSettingDef[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid settings in ${source}: expected an array.`);
  }
  const out: AgentSettingDef[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      throw new Error(`Invalid setting entry in ${source}.`);
    }
    const key = asString(item.key);
    const kind = item.kind;
    if (!key || (kind !== "showArchived" && kind !== "showSubagent" && kind !== "custom")) {
      throw new Error(`Invalid setting entry in ${source}: key/kind are required.`);
    }
    const defaultValue = item.defaultValue;
    if (!isSettingValue(defaultValue)) {
      throw new Error(
        `Invalid setting "${key}" in ${source}: defaultValue must be boolean, string, finite number, or string[].`
      );
    }
    const typeRaw = item.type;
    if (
      typeRaw !== undefined &&
      typeRaw !== "boolean" &&
      typeRaw !== "string" &&
      typeRaw !== "number" &&
      typeRaw !== "enum" &&
      typeRaw !== "stringArray"
    ) {
      throw new Error(`Invalid setting "${key}" in ${source}: unsupported type.`);
    }
    const enumRaw = item.enum;
    if (enumRaw !== undefined && (!Array.isArray(enumRaw) || enumRaw.some((x) => typeof x !== "string"))) {
      throw new Error(`Invalid setting "${key}" in ${source}: enum must be string[].`);
    }
    const enumLabelsRaw = item.enumLabels;
    if (enumLabelsRaw !== undefined && !isRecord(enumLabelsRaw)) {
      throw new Error(`Invalid setting "${key}" in ${source}: enumLabels must be an object.`);
    }
    const enumLabels = isRecord(enumLabelsRaw)
      ? Object.fromEntries(
          Object.entries(enumLabelsRaw).filter((entry): entry is [string, string] => typeof entry[1] === "string")
        )
      : undefined;
    const minimum = typeof item.minimum === "number" && Number.isFinite(item.minimum) ? item.minimum : undefined;
    const maximum = typeof item.maximum === "number" && Number.isFinite(item.maximum) ? item.maximum : undefined;
    out.push({
      key,
      kind,
      defaultValue,
      ...(asString(item.settingKey) ? { settingKey: asString(item.settingKey) } : {}),
      ...(typeRaw ? { type: typeRaw } : {}),
      ...(Array.isArray(enumRaw) ? { enum: [...(enumRaw as string[])] } : {}),
      ...(enumLabels ? { enumLabels } : {}),
      ...(minimum !== undefined ? { minimum } : {}),
      ...(maximum !== undefined ? { maximum } : {}),
      ...(asString(item.label) ? { label: asString(item.label) } : {}),
      ...(asString(item.description) ? { description: asString(item.description) } : {}),
      ...(asString(item.labelKey) ? { labelKey: asString(item.labelKey) } : {}),
      ...(asString(item.descriptionKey) ? { descriptionKey: asString(item.descriptionKey) } : {})
    });
  }
  return out;
}

function isSettingValue(value: unknown): value is AgentSettingValue {
  return (
    typeof value === "boolean" ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (Array.isArray(value) && value.every((entry) => typeof entry === "string"))
  );
}

function normalizeCli(raw: unknown, source: string): AgentCliSpec | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new Error(`Invalid cli in ${source}: expected an object.`);
  }
  const resumeTemplate = asString(raw.resumeTemplate);
  const newSessionTemplate = asString(raw.newSessionTemplate);
  const handoffTemplate = asString(raw.handoffTemplate);
  const resumeUnsupportedMessage = asString(raw.resumeUnsupportedMessage);
  const resumeCommandStyleRaw = raw.resumeCommandStyle;
  if (
    resumeCommandStyleRaw !== undefined &&
    resumeCommandStyleRaw !== "flag" &&
    resumeCommandStyleRaw !== "subcommand"
  ) {
    throw new Error(`Invalid cli.resumeCommandStyle in ${source}: expected "flag" or "subcommand".`);
  }
  if (resumeTemplate) {
    validateShellTemplate(resumeTemplate, ["id", "cwd"], "cli.resumeTemplate", source);
  }
  if (newSessionTemplate) {
    validateShellTemplate(newSessionTemplate, ["cwd"], "cli.newSessionTemplate", source);
  }
  if (handoffTemplate) {
    validateShellTemplate(
      handoffTemplate,
      ["cwd", "prompt", "handoffFile"],
      "cli.handoffTemplate",
      source
    );
  }
  if (!resumeTemplate && !newSessionTemplate && !handoffTemplate && !resumeUnsupportedMessage) {
    return undefined;
  }
  return {
    ...(resumeTemplate ? { resumeTemplate } : {}),
    ...(newSessionTemplate ? { newSessionTemplate } : {}),
    ...(handoffTemplate ? { handoffTemplate } : {}),
    ...(resumeUnsupportedMessage ? { resumeUnsupportedMessage } : {}),
    ...(resumeCommandStyleRaw === "subcommand" ? { resumeCommandStyle: "subcommand" as const } : {})
  };
}

function normalizeAcp(raw: unknown, source: string): AgentPluginManifest["acp"] {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new Error(`Invalid acp in ${source}: expected an object.`);
  }
  const launchRaw = raw.launch;
  if (!isRecord(launchRaw)) {
    throw new Error(`Invalid acp.launch in ${source}: expected an object with command/args.`);
  }
  const command = asString(launchRaw.command);
  if (!command) {
    throw new Error(`Invalid acp.launch.command in ${source}.`);
  }
  const argsRaw = launchRaw.args;
  if (argsRaw !== undefined && (!Array.isArray(argsRaw) || argsRaw.some((x) => typeof x !== "string"))) {
    throw new Error(`Invalid acp.launch.args in ${source}: expected string[].`);
  }
  const metaRaw = raw.clientCapabilitiesMeta;
  if (metaRaw !== undefined && !isRecord(metaRaw)) {
    throw new Error(`Invalid acp.clientCapabilitiesMeta in ${source}: expected an object.`);
  }
  const labelKey = asString(raw.labelKey);
  const descriptionKey = asString(raw.descriptionKey);
  const settingsTitleKey = asString(raw.settingsTitleKey);
  const settingsDescriptionKey = asString(raw.settingsDescriptionKey);
  const settingsCommandDescriptionKey = asString(raw.settingsCommandDescriptionKey);
  const settingsArgsDescriptionKey = asString(raw.settingsArgsDescriptionKey);
  const extraPathDirsRaw = raw.extraPathDirs;
  if (
    extraPathDirsRaw !== undefined &&
    (!Array.isArray(extraPathDirsRaw) || extraPathDirsRaw.some((x) => typeof x !== "string" || !x.trim()))
  ) {
    throw new Error(`Invalid acp.extraPathDirs in ${source}: expected non-empty string[].`);
  }
  const extraPathDirs = Array.isArray(extraPathDirsRaw)
    ? (extraPathDirsRaw as string[]).map((x) => x.trim())
    : [];
  for (const dir of extraPathDirs) {
    validatePathTemplate(dir, "acp.extraPathDirs", source);
  }
  const steeringPathsRaw = raw.steeringPaths;
  if (
    steeringPathsRaw !== undefined &&
    (!Array.isArray(steeringPathsRaw) || steeringPathsRaw.some((x) => typeof x !== "string" || !x.trim()))
  ) {
    throw new Error(`Invalid acp.steeringPaths in ${source}: expected non-empty string[].`);
  }
  const steeringPaths = Array.isArray(steeringPathsRaw)
    ? (steeringPathsRaw as string[]).map((x) => x.trim())
    : [];
  return {
    launch: { command, args: Array.isArray(argsRaw) ? [...argsRaw] : [] },
    description: asString(raw.description) ?? "ACP agent",
    supportsHandoff: raw.supportsHandoff !== false,
    ...(metaRaw ? { clientCapabilitiesMeta: { ...metaRaw } } : {}),
    ...(labelKey ? { labelKey } : {}),
    ...(descriptionKey ? { descriptionKey } : {}),
    ...(settingsTitleKey ? { settingsTitleKey } : {}),
    ...(settingsDescriptionKey ? { settingsDescriptionKey } : {}),
    ...(settingsCommandDescriptionKey ? { settingsCommandDescriptionKey } : {}),
    ...(settingsArgsDescriptionKey ? { settingsArgsDescriptionKey } : {}),
    ...(extraPathDirs.length ? { extraPathDirs } : {}),
    ...(steeringPaths.length ? { steeringPaths } : {})
  };
}

function normalizeMcp(raw: unknown, source: string): AgentPluginManifest["mcp"] {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new Error(`Invalid mcp in ${source}: expected an object.`);
  }
  const format = raw.format === undefined ? "json-mcpServers" : raw.format;
  if (typeof format !== "string" || !MCP_FORMATS.has(format as AgentMcpConfigFormat)) {
    throw new Error(`Invalid mcp.format in ${source}.`);
  }
  const configPath = asString(raw.configPath) ?? "{homeDir}/.{id}/mcp.json";
  validatePathTemplate(configPath, "mcp.configPath", source);
  const detectRaw = raw.detectPaths;
  if (detectRaw !== undefined && (!Array.isArray(detectRaw) || detectRaw.some((x) => typeof x !== "string"))) {
    throw new Error(`Invalid mcp.detectPaths in ${source}: expected string[].`);
  }
  const detectPaths = Array.isArray(detectRaw)
    ? (detectRaw as string[]).filter((x) => x.trim()).map((x) => x.trim())
    : [];
  for (const item of detectPaths) {
    validatePathTemplate(item, "mcp.detectPaths", source);
  }
  const order = typeof raw.order === "number" && Number.isFinite(raw.order) ? raw.order : undefined;
  return {
    ...(asString(raw.clientId) ? { clientId: asString(raw.clientId) } : {}),
    label: asString(raw.label) ?? "MCP Agent",
    format: format as AgentMcpConfigFormat,
    configPath,
    ...(detectPaths.length ? { detectPaths } : {}),
    ...(order !== undefined ? { order } : {})
  };
}

function normalizeHook(raw: unknown, source: string, fallbackLabel: string): AgentPluginManifest["hook"] {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new Error(`Invalid hook in ${source}: expected an object.`);
  }
  const format = raw.format === undefined ? "json-claude-settings" : raw.format;
  if (typeof format !== "string" || !HOOK_FORMATS[format as AgentHookConfigFormat]) {
    throw new Error(`Invalid hook.format in ${source}.`);
  }
  const configPath = asString(raw.configPath) ?? "{homeDir}/.{id}/settings.json";
  validatePathTemplate(configPath, "hook.configPath", source);
  const detectRaw = raw.detectPaths;
  if (detectRaw !== undefined && (!Array.isArray(detectRaw) || detectRaw.some((x) => typeof x !== "string"))) {
    throw new Error(`Invalid hook.detectPaths in ${source}: expected string[].`);
  }
  const detectPaths = Array.isArray(detectRaw)
    ? (detectRaw as string[]).filter((x) => x.trim()).map((x) => x.trim())
    : [configPath];
  for (const item of detectPaths) {
    validatePathTemplate(item, "hook.detectPaths", source);
  }
  const order = typeof raw.order === "number" && Number.isFinite(raw.order) ? raw.order : undefined;
  return {
    ...(asString(raw.clientId) ? { clientId: asString(raw.clientId) } : {}),
    label: asString(raw.label) ?? fallbackLabel,
    format: format as AgentHookConfigFormat,
    event: asString(raw.event) ?? "UserPromptSubmit",
    configPath,
    detectPaths,
    ...(order !== undefined ? { order } : {})
  };
}

const TURN_FORMATS = new Set<AgentTurnFormat>(["generic", "chat", "codex", "claude", "pi", "grok", "cursor"]);

function normalizeTurnSchema(raw: unknown, source: string): AgentTurnSchema | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new Error(`Invalid turnSchema in ${source}: expected an object.`);
  }
  const formatRaw = raw.format;
  if (formatRaw !== undefined && (typeof formatRaw !== "string" || !TURN_FORMATS.has(formatRaw as AgentTurnFormat))) {
    throw new Error(`Invalid turnSchema.format in ${source}.`);
  }
  const roleField = asString(raw.roleField);
  const contentField = asString(raw.contentField);
  const messageField = asString(raw.messageField);
  const timestampField = asString(raw.timestampField);
  const schema: AgentTurnSchema = {
    ...(formatRaw ? { format: formatRaw as AgentTurnFormat } : {}),
    ...(roleField ? { roleField } : {}),
    ...(contentField ? { contentField } : {}),
    ...(messageField ? { messageField } : {}),
    ...(timestampField ? { timestampField } : {})
  };
  return Object.keys(schema).length ? schema : undefined;
}

function normalizeSync(raw: unknown, source: string, home: AgentPluginManifest["home"]): AgentPluginManifest["sync"] {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new Error(`Invalid sync in ${source}: expected an object.`);
  }
  const kind = raw.kind ?? "jsonl";
  if (kind !== "jsonl") {
    throw new Error(`Unsupported sync.kind "${String(kind)}" in ${source}.`);
  }
  if (!home?.defaultPath?.trim()) {
    throw new Error(`Plugin with sync requires home.defaultPath in ${source}`);
  }
  const sessionsSubdir = validateSafeSubdir(
    asString(raw.sessionsSubdir) ?? ".",
    source
  );
  const cwdField = asString(raw.cwdField) ?? "cwd";
  const titleField = asString(raw.titleField) ?? "title";
  return { kind: "jsonl", sessionsSubdir, cwdField, titleField };
}

function normalizeCapabilities(
  raw: unknown,
  manifest: Pick<AgentPluginManifest, "cli" | "acp" | "mcp" | "sync">,
  source: string
): AgentCapabilities {
  if (raw !== undefined && !isRecord(raw)) {
    throw new Error(`Invalid capabilities in ${source}: expected an object.`);
  }
  const sourceCaps = isRecord(raw) ? raw : {};
  const bool = (key: string, fallback: boolean): boolean =>
    typeof sourceCaps[key] === "boolean" ? (sourceCaps[key] as boolean) : fallback;
  const hasResume = Boolean(manifest.cli?.resumeTemplate);
  const hasNewSession = Boolean(manifest.cli?.newSessionTemplate);
  const hasHandoffCli = Boolean(manifest.cli?.handoffTemplate);
  const hasHandoffAcp = Boolean(manifest.acp && manifest.acp.supportsHandoff !== false);
  const channel = asString(sourceCaps.handoffCustomChannel);
  if (channel && !AGENT_PLUGIN_ID_PATTERN.test(channel)) {
    throw new Error(`Invalid capabilities.handoffCustomChannel "${channel}" in ${source}.`);
  }
  return {
    sync: bool("sync", Boolean(manifest.sync)),
    resume: bool("resume", hasResume),
    newSession: bool("newSession", hasNewSession),
    preview: bool("preview", Boolean(manifest.sync)),
    rename: bool("rename", false),
    handoffCli: bool("handoffCli", hasHandoffCli),
    handoffAcp: bool("handoffAcp", hasHandoffAcp),
    ...(channel ? { handoffCustomChannel: channel } : {})
  };
}

/** Validate and normalize raw JSON/code manifest data. Throws a descriptive Error. */
export function validateAgentPluginManifest(
  raw: unknown,
  source = "<plugin>"
): AgentPluginManifest {
  if (!isRecord(raw)) {
    throw new Error(`Invalid plugin manifest in ${source}: expected an object.`);
  }
  const id = asString(raw.id);
  if (!id || !AGENT_PLUGIN_ID_PATTERN.test(id) || RESERVED_PLUGIN_IDS.has(id.toLowerCase())) {
    throw new Error(`Invalid plugin id "${String(raw.id)}" in ${source}.`);
  }
  const label = asString(raw.label);
  if (!label) {
    throw new Error(`Missing plugin label in ${source}.`);
  }
  const apiVersion = raw.apiVersion === undefined ? AGENT_PLUGIN_API_VERSION : raw.apiVersion;
  if (apiVersion !== AGENT_PLUGIN_API_VERSION) {
    throw new Error(
      `Unsupported plugin apiVersion "${String(apiVersion)}" in ${source}; expected ${AGENT_PLUGIN_API_VERSION}.`
    );
  }
  const version = asString(raw.version) ?? "1.0.0";
  const home = normalizeHome(raw.home, source);
  const cli = normalizeCli(raw.cli, source);
  const acp = normalizeAcp(raw.acp, source);
  const mcp = normalizeMcp(raw.mcp, source);
  const hook = normalizeHook(raw.hook, source, label);
  const sync = normalizeSync(raw.sync, source, home);
  const icon = normalizeIcon(raw.icon, id, source);
  const aliases = normalizeAliases(raw.aliases, source);
  const settings = normalizeSettings(raw.settings, source);
  const turnSchema = normalizeTurnSchema(raw.turnSchema, source);
  const capabilities = normalizeCapabilities(raw.capabilities, { cli, acp, mcp, sync }, source);
  const newSessionActionId =
    asString(raw.newSessionActionId) ??
    (capabilities.newSession ? `newExternalSession.${id}` : undefined);
  const newSessionLabelKey = asString(raw.newSessionLabelKey);
  const handoffLabelKey = asString(raw.handoffLabelKey);
  const handoffChannelLabelKey = asString(raw.handoffChannelLabelKey);
  const editorNewSessionLabelKey = asString(raw.editorNewSessionLabelKey);
  const quickpickLabelKey = asString(raw.quickpickLabelKey);
  const quickpickDescriptionKey = asString(raw.quickpickDescriptionKey);
  const quickpickDescription = asString(raw.quickpickDescription);
  const runningSessionSubdirRaw = asString(raw.runningSessionSubdir);
  const runningSessionSubdir = runningSessionSubdirRaw
    ? validateSafeSubdir(runningSessionSubdirRaw, source)
    : undefined;
  const description = asString(raw.description);
  return {
    apiVersion: AGENT_PLUGIN_API_VERSION,
    version,
    id,
    label,
    ...(description ? { description } : {}),
    ...(newSessionActionId ? { newSessionActionId } : {}),
    ...(newSessionLabelKey ? { newSessionLabelKey } : {}),
    ...(handoffLabelKey ? { handoffLabelKey } : {}),
    ...(handoffChannelLabelKey ? { handoffChannelLabelKey } : {}),
    ...(editorNewSessionLabelKey ? { editorNewSessionLabelKey } : {}),
    ...(quickpickLabelKey ? { quickpickLabelKey } : {}),
    ...(quickpickDescriptionKey ? { quickpickDescriptionKey } : {}),
    ...(quickpickDescription ? { quickpickDescription } : {}),
    ...(raw.defaultNewSession === true ? { defaultNewSession: true } : {}),
    ...(raw.defaultAcp === true ? { defaultAcp: true } : {}),
    ...(runningSessionSubdir ? { runningSessionSubdir } : {}),
    ...(raw.preserveStaleSync === true ? { preserveStaleSync: true } : {}),
    icon,
    ...(aliases ? { aliases } : {}),
    ...(home ? { home } : {}),
    ...(settings.length ? { settings } : {}),
    capabilities,
    ...(sync ? { sync } : {}),
    ...(turnSchema ? { turnSchema } : {}),
    ...(cli ? { cli } : {}),
    ...(acp ? { acp } : {}),
    ...(mcp ? { mcp } : {}),
    ...(hook ? { hook } : {})
  };
}

/** Validate a plugin manifest and ensure required identifier/version fields exist. */
export function normalizeAgentPluginManifest(
  manifest: AgentPluginManifest,
  source = manifest.id
): AgentPluginManifest {
  return validateAgentPluginManifest(manifest as unknown, source);
}
