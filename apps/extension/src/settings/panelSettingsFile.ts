import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { getPluginPhysicalSettingKeys, providerRegistry } from "@agent-resume/core/extension";
import { expandHome } from "../history/pathUtils";

/** Local panelHome settings.json bridge between extension and CLI/MCP hosts. */
export interface PanelSettingsFile {
  panelHome?: string;
  llm: {
    baseUrl: string;
    model: string;
    apiKey?: string;
    outputLanguage?: string;
    maxContextChars?: number;
    requestTimeoutMs?: number;
  };
  /** Conversation model; omitted fields fall back to llm at runtime. */
  chatLlm?: {
    baseUrl?: string;
    model?: string;
    apiKey?: string;
  };
  embedding: {
    baseUrl?: string;
    model: string;
    apiKey?: string;
  };
  report?: {
    preset?: string;
    customFormat?: string;
  };
  /** Flat plugin setting physical keys (homes + settings), e.g. codexHome. */
  [settingKey: string]: unknown;
}

const RESERVED_PANEL_FILE_KEYS = new Set([
  "panelHome",
  "llm",
  "chatLlm",
  "embedding",
  "report",
  "agentHomes"
]);

const DEFAULT_PANEL_HOME = "~/.agent-resume-panel";

function resolveExtensionPanelHome(): string {
  const configured = vscode.workspace.getConfiguration("agentResume").get<string>("panelHome", DEFAULT_PANEL_HOME);
  return expandHome(configured?.trim() || DEFAULT_PANEL_HOME);
}

function panelSettingsFilePath(panelHome?: string): string {
  return path.join(panelHome ?? resolveExtensionPanelHome(), "settings.json");
}

function defaultFile(): PanelSettingsFile {
  return {
    panelHome: DEFAULT_PANEL_HOME,
    llm: {
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      outputLanguage: "auto",
      maxContextChars: 120_000
    },
    embedding: {
      model: "text-embedding-3-small"
    }
  };
}

function mergeFile(partial: Partial<PanelSettingsFile> | null | undefined): PanelSettingsFile {
  const base = defaultFile();
  if (!partial || typeof partial !== "object") {
    return base;
  }
  const merged: PanelSettingsFile = {
    panelHome: partial.panelHome?.trim() || base.panelHome,
    llm: { ...base.llm, ...(partial.llm || {}) },
    chatLlm:
      partial.chatLlm || base.chatLlm
        ? { ...(base.chatLlm || {}), ...(partial.chatLlm || {}) }
        : undefined,
    embedding: { ...base.embedding, ...(partial.embedding || {}) },
    report: partial.report ? { ...partial.report } : base.report
  };
  const legacyHomes = partial.agentHomes;
  if (legacyHomes && typeof legacyHomes === "object") {
    for (const [key, value] of Object.entries(legacyHomes as Record<string, unknown>)) {
      if (value !== undefined && !RESERVED_PANEL_FILE_KEYS.has(key)) {
        merged[key] = value;
      }
    }
  }
  for (const [key, value] of Object.entries(partial)) {
    if (!RESERVED_PANEL_FILE_KEYS.has(key) && value !== undefined) {
      merged[key] = value;
    }
  }
  return merged;
}

function parseFile(raw: string): PanelSettingsFile {
  try {
    return mergeFile(JSON.parse(raw) as Partial<PanelSettingsFile>);
  } catch {
    return defaultFile();
  }
}

export function loadPanelSettingsFileSync(panelHome?: string): PanelSettingsFile {
  const file = panelSettingsFilePath(panelHome);
  try {
    const raw = fs.readFileSync(file, "utf8");
    return parseFile(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return defaultFile();
    }
    throw error;
  }
}

export async function loadPanelSettingsFile(panelHome?: string): Promise<PanelSettingsFile> {
  const file = panelSettingsFilePath(panelHome);
  try {
    const raw = await fsPromises.readFile(file, "utf8");
    return parseFile(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return defaultFile();
    }
    throw error;
  }
}

async function savePanelSettingsFile(
  settings: PanelSettingsFile,
  panelHome?: string
): Promise<string> {
  const home = panelHome ?? resolveExtensionPanelHome();
  await fsPromises.mkdir(home, { recursive: true });
  const file = panelSettingsFilePath(home);
  const merged = mergeFile(settings);
  const toWrite: PanelSettingsFile = {
    ...merged,
    panelHome: merged.panelHome || DEFAULT_PANEL_HOME
  };
  await fsPromises.writeFile(file, `${JSON.stringify(toWrite, null, 2)}\n`, "utf8");
  return file;
}

/** True when VS Code has an explicit user/workspace value for this key. */
function hasExplicitVsCodeSetting(key: string): boolean {
  const config = vscode.workspace.getConfiguration("agentResume");
  const inspected = config.inspect(key);
  if (!inspected) {
    return false;
  }
  return (
    inspected.globalValue !== undefined ||
    inspected.workspaceValue !== undefined ||
    inspected.workspaceFolderValue !== undefined
  );
}

/**
 * Prefer explicit VS Code setting; otherwise use panel settings.json value; else default.
 */
export function readLlmSettingWithPanelFallback<T>(
  key: string,
  panelValue: T | undefined,
  defaultValue: T
): T {
  if (hasExplicitVsCodeSetting(key)) {
    const config = vscode.workspace.getConfiguration("agentResume");
    const value = config.get<T>(key);
    return value === undefined ? defaultValue : value;
  }

  if (panelValue !== undefined && panelValue !== null && String(panelValue).trim() !== "") {
    return panelValue;
  }

  const config = vscode.workspace.getConfiguration("agentResume");
  const value = config.get<T>(key);
  return value === undefined ? defaultValue : value;
}

function collectPluginSettingEntries(
  existing: PanelSettingsFile,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  const config = vscode.workspace.getConfiguration("agentResume");
  const entries: Record<string, unknown> = {};
  for (const plugin of providerRegistry.all()) {
    for (const key of getPluginPhysicalSettingKeys(plugin.manifest)) {
      if (key in overrides) {
        entries[key] = overrides[key];
      } else if (hasExplicitVsCodeSetting(key)) {
        entries[key] = config.get(key);
      } else if (existing[key] !== undefined) {
        entries[key] = existing[key];
      }
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (!RESERVED_PANEL_FILE_KEYS.has(key)) {
      entries[key] = value;
    }
  }
  return entries;
}

export async function syncPanelPluginSettings(
  overrides: Record<string, unknown> = {}
): Promise<string> {
  const home = resolveExtensionPanelHome();
  const current = await loadPanelSettingsFile(home);
  const entries = collectPluginSettingEntries(current, overrides);
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) {
      current[key] = value;
    }
  }
  const config = vscode.workspace.getConfiguration("agentResume");
  current.panelHome = config.get<string>("panelHome", DEFAULT_PANEL_HOME);
  return savePanelSettingsFile(current, home);
}

export async function upsertPanelPluginSettings(
  entries: Record<string, unknown>
): Promise<string> {
  const merged = collectPluginSettingEntries(await loadPanelSettingsFile(), entries);
  return syncPanelPluginSettings(merged);
}

export async function upsertPanelLlmFields(input: {
  baseUrl?: string;
  model?: string;
  outputLanguage?: string;
  maxContextChars?: number;
  apiKey?: string | null;
  clearApiKey?: boolean;
}): Promise<string> {
  const home = resolveExtensionPanelHome();
  const current = await loadPanelSettingsFile(home);

  if (input.baseUrl !== undefined) {
    current.llm.baseUrl = input.baseUrl.trim() || current.llm.baseUrl;
  }
  if (input.model !== undefined) {
    current.llm.model = input.model.trim() || current.llm.model;
  }
  if (input.outputLanguage !== undefined) {
    current.llm.outputLanguage = input.outputLanguage.trim() || current.llm.outputLanguage;
  }
  if (input.maxContextChars !== undefined && Number.isFinite(input.maxContextChars)) {
    current.llm.maxContextChars = input.maxContextChars;
  }
  if (input.clearApiKey) {
    delete current.llm.apiKey;
  } else if (input.apiKey !== undefined && input.apiKey !== null) {
    const trimmed = input.apiKey.trim();
    if (trimmed) {
      current.llm.apiKey = trimmed;
    }
  }

  for (const [key, value] of Object.entries(collectPluginSettingEntries(current))) {
    if (value !== undefined) {
      current[key] = value;
    }
  }
  const config = vscode.workspace.getConfiguration("agentResume");
  current.panelHome = config.get<string>("panelHome", DEFAULT_PANEL_HOME);

  return savePanelSettingsFile(current, home);
}

export async function upsertPanelReportFormat(input: {
  preset: string;
  customFormat: string;
}): Promise<string> {
  const home = resolveExtensionPanelHome();
  const current = await loadPanelSettingsFile(home);
  current.report = {
    preset: input.preset,
    customFormat: input.customFormat
  };
  return savePanelSettingsFile(current, home);
}
