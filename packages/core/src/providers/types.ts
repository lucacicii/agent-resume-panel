import type { AgentSession } from "../catalog/types";

export type AgentIconKind = "color" | "themed" | "png";

export interface AgentIconSpec {
  kind: AgentIconKind;
  /** Filename under resources/agents/ (or plugin assets dir when source === "external"). */
  file: string;
  /** Fallback VS Code codicon id. */
  codicon: string;
}

export type AgentSettingValue = boolean | string | number | string[];
export type AgentSettingType = "boolean" | "string" | "number" | "enum" | "stringArray";

export interface AgentHomeSpec {
  /** Legacy/VS Code setting key (e.g. "codexHome"). */
  settingKey: string;
  /** Default home path (may contain "~"). */
  defaultPath: string;
  /** Default shown in the settings page; defaults to defaultPath. Empty string means auto-detect. */
  settingDefault?: string;
  /** Optional environment variable override (e.g. "GROK_HOME"). */
  envVar?: string;
  label?: string;
  description?: string;
  labelKey?: string;
  descriptionKey?: string;
}

export interface AgentSettingDef {
  /** Setting key in VS Code / panel settings (e.g. "showSubagentCodex"). */
  settingKey?: string;
  key: string;
  kind: "showArchived" | "showSubagent" | "custom";
  defaultValue: AgentSettingValue;
  type?: AgentSettingType;
  enum?: string[];
  enumLabels?: Record<string, string>;
  minimum?: number;
  maximum?: number;
  label?: string;
  description?: string;
  labelKey?: string;
  descriptionKey?: string;
}

export interface AgentCliHandoffContext {
  projectPath: string;
  composedMessage: string;
  handoffFilePath: string;
  useInline: boolean;
  prompt: string;
}

export interface AgentCliSpec {
  /** Template supporting {id}, {cwd}; values are shell-quoted. */
  resumeTemplate?: string;
  /** Template supporting {cwd}; values are shell-quoted. */
  newSessionTemplate?: string;
  /** Template supporting {cwd}, {prompt}, {handoffFile}; values are shell-quoted. */
  handoffTemplate?: string;
  /** Explicit message when CLI resume is intentionally unsupported (e.g. desktop-only IDE). */
  resumeUnsupportedMessage?: string;
  /** Resume argument style for terminal argv detection: flag (default) or subcommand (e.g. codex resume <id>). */
  resumeCommandStyle?: "flag" | "subcommand";
}

export interface AgentCliHooks {
  buildResumeCommand?: (session: { id: string; projectPath: string }) => string;
  buildResumeFollowUpCommand?: (
    session: { id: string; projectPath: string },
    prompt: string,
    handoffFilePath?: string
  ) => string;
  buildNewSessionCommand?: (projectPath: string) => string;
  buildHandoffCommand?: (ctx: AgentCliHandoffContext) => string;
}

export interface AgentAcpLaunchContext {
  args: string[];
  env: NodeJS.ProcessEnv;
  projectPath?: string;
  resolveExecutable: (name: string, pathEnv: string) => string | undefined;
}

export interface AgentAcpSpec {
  launch: { command: string; args: string[] };
  description: string;
  supportsHandoff: boolean;
  /** Extra clientCapabilities._meta entries sent during ACP initialize. */
  clientCapabilitiesMeta?: Record<string, unknown>;
  labelKey?: string;
  descriptionKey?: string;
  settingsTitleKey?: string;
  settingsDescriptionKey?: string;
  settingsCommandDescriptionKey?: string;
  settingsArgsDescriptionKey?: string;
  /** Extra PATH directories (path templates supporting {homeDir}, {env:NAME}) for provider binaries. */
  extraPathDirs?: string[];
  /** Dotted paths in the ACP initialize response indicating prompt steering support. */
  steeringPaths?: string[];
}

export interface AgentAcpHooks {
  /** Optional per-provider launch argument / env adjustment hook. */
  prepareLaunch?: (ctx: AgentAcpLaunchContext) => { args: string[]; env: NodeJS.ProcessEnv };
}

export type AgentMcpConfigFormat =
  | "json-mcpServers"
  | "json-vscode-servers"
  | "json-opencode"
  | "toml-mcp_servers";

export interface AgentMcpEnv {
  homeDir: string;
  platform: NodeJS.Platform;
  xdgConfigHome?: string;
  appDataDir?: string;
}

export interface AgentMcpSpec {
  /** Optional MCP client id override when it differs from provider id (e.g. "antigravity" for "agy"). */
  clientId?: string;
  label: string;
  format: AgentMcpConfigFormat;
  /** Path template supporting {homeDir}, {xdgConfigHome}, {appDataDir}, {platform}. */
  configPath?: string;
  /** Path templates supporting {homeDir}, {xdgConfigHome}, {appDataDir}, {platform}. */
  detectPaths?: string[];
  /** Ascending display order among MCP clients; plugins without an order keep registry order. */
  order?: number;
}

export interface AgentMcpHooks {
  resolvePaths?: (env: AgentMcpEnv) => {
    configPath: string;
    detectPaths: string[];
  };
}

export type AgentHookConfigFormat =
  | "json-claude-settings"
  | "json-mcode-hooks"
  | "json-agy-hooks"
  | "json-alma-hooks"
  | "pi-extension"
  | "opencode-plugin";

export interface AgentHookSpec {
  /** Optional hook client id override when it differs from provider id. */
  clientId?: string;
  label: string;
  format: AgentHookConfigFormat;
  /** Prompt-submit hook event name, e.g. "UserPromptSubmit". */
  event: string;
  /** Path template supporting {homeDir}, {xdgConfigHome}, {appDataDir}, {platform}. */
  configPath?: string;
  /** Path templates supporting {homeDir}, {xdgConfigHome}, {appDataDir}, {platform}. */
  detectPaths?: string[];
  /** Ascending display order among hook clients; plugins without an order keep registry order. */
  order?: number;
}

export interface AgentHookHooks {
  resolvePaths?: (env: AgentMcpEnv) => {
    configPath: string;
    detectPaths: string[];
  };
}

export interface AgentAliasRule {
  match: "includes" | "word";
  token: string;
}

export interface AgentCapabilities {
  sync: boolean;
  resume: boolean;
  newSession: boolean;
  preview: boolean;
  rename: boolean;
  handoffCli: boolean;
  handoffAcp: boolean;
  handoffCustomChannel?: string;
}

export interface DeclarativeSyncSpec {
  kind: "jsonl";
  /** Relative subdirectory under homePath to scan for *.jsonl files (default "."). */
  sessionsSubdir?: string;
  /** Optional JSON field names in header/rows. */
  cwdField?: string;
  titleField?: string;
}

export type AgentTurnFormat = "generic" | "chat" | "codex" | "claude" | "pi" | "grok" | "cursor";

/** Transcript turn parsing schema; built-ins declare their JSONL dialect, external plugins default to generic fields. */
export interface AgentTurnSchema {
  format?: AgentTurnFormat;
  roleField?: string;
  contentField?: string;
  messageField?: string;
  timestampField?: string;
}

export interface AgentHandoffHookInput {
  targetProvider: string;
  projectPath: string;
  composedMessage: string;
  handoffFilePath?: string;
  panelHome: string;
  sourceKind: "cli" | "acp";
  sourceProvider: string;
  sessionId: string;
  title: string;
}

export interface AgentHandoffHookResult {
  detail?: string;
}

export type AgentHandoffCanDeliverInput = Omit<AgentHandoffHookInput, "panelHome">;

export interface AgentHandoffHooks {
  canDeliver?: (input: AgentHandoffCanDeliverInput) => boolean;
  deliver: (input: AgentHandoffHookInput) => AgentHandoffHookResult | Promise<AgentHandoffHookResult>;
}

export interface AgentSearchBody {
  body: string;
  lastAssistantSnippet: string;
  turnCount: number;
  createdAtMs: number;
}

export interface AgentSearchTurn {
  index: number;
  role: "user" | "assistant";
  text: string;
  timestampMs?: number;
}

export interface AgentSearchTurnRefs {
  kind?: string;
  dialect?: string;
  paths?: string[];
  dbPath?: string;
  threadPath?: string;
}

export interface AgentSearchHooks {
  /** Provider-specific transcript turn loading for previews/slices. */
  loadTurns?: (ctx: {
    sessionId: string;
    panelHome: string;
    homePath?: string;
    refs?: AgentSearchTurnRefs;
  }) => AgentSearchTurn[] | Promise<AgentSearchTurn[]>;
  /** Provider-specific file resolution; overrides generic transcript refs. */
  resolveFiles?: (ctx: { sessionId: string; homePath?: string }) => string[] | Promise<string[]>;
  /** Extract search artifacts from provider-specific files. */
  extractFromFiles?: (
    ctx: { files: string[]; maxBodyChars: number }
  ) => AgentSearchBody | Promise<AgentSearchBody>;
  /** Fallback body when provider-specific files are absent (e.g. history database). */
  fallbackBody?: (
    ctx: { sessionId: string; homePath?: string; maxBodyChars: number; cache: Map<string, unknown> }
  ) => string | Promise<string>;
}

export interface AgentPluginManifest {
  apiVersion: 1;
  version: string;
  id: string;
  label: string;
  description?: string;
  /** Project-menu action id (e.g. "newCodexSession") for sidebar/command wiring. */
  newSessionActionId?: string;
  /** i18n key for project-menu new-session action label. */
  newSessionLabelKey?: string;
  /** i18n key for handoff target label. */
  handoffLabelKey?: string;
  /** i18n key for handoff delivery channel label (custom channel plugins). */
  handoffChannelLabelKey?: string;
  /** i18n key for editorNewSessionProvider setting label. */
  editorNewSessionLabelKey?: string;
  /** i18n key for new-session Quick Pick label (falls back to label). */
  quickpickLabelKey?: string;
  /** i18n key for new-session Quick Pick description. */
  quickpickDescriptionKey?: string;
  /** Literal new-session Quick Pick description fallback. */
  quickpickDescription?: string;
  /** Default provider for editor new-session when setting is unset/invalid. */
  defaultNewSession?: boolean;
  /** Default provider for ACP host/chat when none is specified. */
  defaultAcp?: boolean;
  /** Relative subdirectory under home containing per-TTY running-session records. */
  runningSessionSubdir?: string;
  /** Do not purge catalog rows when a sync yields a partial read (e.g. cursor). */
  preserveStaleSync?: boolean;
  icon: AgentIconSpec;
  aliases?: AgentAliasRule[];
  home?: AgentHomeSpec;
  settings?: AgentSettingDef[];
  capabilities: AgentCapabilities;
  sync?: DeclarativeSyncSpec;
  turnSchema?: AgentTurnSchema;
  cli?: AgentCliSpec;
  acp?: AgentAcpSpec;
  mcp?: AgentMcpSpec;
  hook?: AgentHookSpec;
}

export interface ProviderSyncSession extends AgentSession {
  transcriptKind?: string;
  transcriptRefs?: string;
  sourceSig?: string;
}

export interface ProviderSyncResult {
  provider: string;
  sessions: ProviderSyncSession[];
  excludedSessionIds?: string[];
  excludedSubagentIds?: string[];
  warning?: string;
  failed?: boolean;
  missingHome?: boolean;
}

export interface ProviderSyncContext {
  homePath: string;
  panelHome: string;
  options: Record<string, AgentSettingValue | undefined>;
  knownAcpSessionIds: ReadonlySet<string>;
}

export interface AgentPluginContext {
  pluginDir: string;
  panelHome: string;
  host: "extension" | "mcp" | "acp-host";
  apiVersion: 1;
  log?: (message: string) => void;
}

export interface AgentPluginSelfCheckContext {
  pluginHome?: string;
  panelHome: string;
  homeExists: boolean;
}

export interface AgentPluginSelfCheckItem {
  id: string;
  status: "ok" | "warn" | "error" | "skipped";
  message: string;
  detail?: string;
}

export interface AgentPluginSelfCheckResult {
  items: AgentPluginSelfCheckItem[];
}

export interface AgentPluginHooks {
  sync?: (ctx: ProviderSyncContext) => Promise<ProviderSyncResult>;
  /** Optional plugin-specific self-check run by the host health check. Read-only. */
  selfCheck?: (
    ctx: AgentPluginSelfCheckContext
  ) => AgentPluginSelfCheckResult | AgentPluginSelfCheckItem[] | void | Promise<AgentPluginSelfCheckResult | AgentPluginSelfCheckItem[] | void>;
  resolveHome?: (configured?: string, env?: NodeJS.ProcessEnv) => string | undefined;
  cli?: AgentCliHooks;
  acp?: AgentAcpHooks;
  mcp?: AgentMcpHooks;
  hook?: AgentHookHooks;
  handoff?: AgentHandoffHooks;
  search?: AgentSearchHooks;
  /** Host-specific hooks (extension preview/rename/terminal hooks or external integrations). */
  extension?: Record<string, unknown>;
  /** Release timers/listeners/subprocesses created by the module or hooks. */
  dispose?: () => void | Promise<void>;
}

export interface AgentPluginModule {
  manifest: AgentPluginManifest;
  create?: (ctx: AgentPluginContext) => AgentPluginHooks | Promise<AgentPluginHooks>;
  hooks?: AgentPluginHooks;
}

export interface ResolvedAgentPlugin {
  manifest: AgentPluginManifest;
  hooks: AgentPluginHooks;
  source: "builtin" | "external";
  /** Set for external plugins loaded from disk. */
  externalSourcePath?: string;
  dir?: string;
  contentHash?: string;
}

/** Backwards-compatible alias for the resolved plugin shape used by the registry. */
export type AgentPlugin = ResolvedAgentPlugin;

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function shellQuotePathForAtRef(filePath: string): string {
  if (/^[A-Za-z0-9_./-]+$/.test(filePath)) {
    return filePath;
  }
  return shellQuote(filePath);
}
