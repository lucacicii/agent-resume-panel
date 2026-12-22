import * as fs from "node:fs";
import { resolveEffectiveOutputLanguage } from "../i18n/outputLanguage";
import { settingsPath } from "../panelHome";
import { normalizeOutputLanguage, type LlmOutputLanguage } from "./languages";

export interface LlmConfig {
  baseUrl: string;
  model: string;
  outputLanguage: LlmOutputLanguage;
  maxContextChars: number;
  requestTimeoutMs: number;
  apiKey: string;
}

export interface LlmConfigOverrides {
  baseUrl?: string;
  model?: string;
  outputLanguage?: string;
  apiKey?: string;
  maxContextChars?: number;
  requestTimeoutMs?: number;
}

export interface PanelLlmSettings {
  baseUrl: string;
  model: string;
  apiKey?: string;
  outputLanguage?: string;
  maxContextChars?: number;
  requestTimeoutMs?: number;
}

export interface PanelSettingsSnapshot {
  llm: PanelLlmSettings;
  report?: {
    preset?: string;
    customFormat?: string;
  };
}

const DEFAULT_LLM_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_LLM_MODEL = "gpt-4o-mini";
const DEFAULT_MAX_CONTEXT_CHARS = 120_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  if (normalized.endsWith("/chat/completions")) {
    return normalized;
  }
  return `${normalized}/chat/completions`;
}

function trimNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function finitePositiveNumber(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Read `<panelHome>/settings.json` without requiring the VS Code extension host. */
export function readPanelSettingsSnapshot(panelHome: string): PanelSettingsSnapshot {
  let raw: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath(panelHome), "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      raw = parsed as Record<string, unknown>;
    }
  } catch {
    // Missing or malformed settings.json falls back to defaults.
  }

  const rawLlm =
    raw.llm && typeof raw.llm === "object" && !Array.isArray(raw.llm)
      ? (raw.llm as Record<string, unknown>)
      : {};
  const rawReport =
    raw.report && typeof raw.report === "object" && !Array.isArray(raw.report)
      ? (raw.report as Record<string, unknown>)
      : undefined;

  return {
    llm: {
      baseUrl: trimNonEmpty(rawLlm.baseUrl) ?? DEFAULT_LLM_BASE_URL,
      model: trimNonEmpty(rawLlm.model) ?? DEFAULT_LLM_MODEL,
      apiKey: trimNonEmpty(rawLlm.apiKey),
      outputLanguage: trimNonEmpty(rawLlm.outputLanguage),
      maxContextChars: finitePositiveNumber(rawLlm.maxContextChars),
      requestTimeoutMs: finitePositiveNumber(rawLlm.requestTimeoutMs)
    },
    report: rawReport
      ? {
          preset: typeof rawReport.preset === "string" ? rawReport.preset : undefined,
          customFormat:
            typeof rawReport.customFormat === "string" ? rawReport.customFormat : undefined
        }
      : undefined
  };
}

/**
 * Resolve an LLM config from panel settings plus environment overrides.
 * API key order: override -> settings.json llm.apiKey -> AGENT_RESUME_LLM_API_KEY.
 */
export function resolvePanelLlmConfig(input: {
  panelHome: string;
  overrides?: LlmConfigOverrides;
  env?: Record<string, string | undefined>;
}): LlmConfig | undefined {
  const snapshot = readPanelSettingsSnapshot(input.panelHome);
  const overrides = input.overrides ?? {};
  const env = input.env ?? process.env;

  const apiKey =
    trimNonEmpty(overrides.apiKey) ??
    snapshot.llm.apiKey ??
    trimNonEmpty(env.AGENT_RESUME_LLM_API_KEY);
  if (!apiKey) {
    return undefined;
  }

  const baseUrl = normalizeBaseUrl(
    trimNonEmpty(overrides.baseUrl) ?? snapshot.llm.baseUrl
  );
  const model = trimNonEmpty(overrides.model) ?? snapshot.llm.model;
  if (!baseUrl || !model) {
    return undefined;
  }

  const effectiveLanguage = resolveEffectiveOutputLanguage({
    outputPreference: trimNonEmpty(overrides.outputLanguage) ?? snapshot.llm.outputLanguage,
    systemLocale: env.LC_ALL || env.LC_MESSAGES || env.LANG
  });

  return {
    baseUrl,
    model,
    outputLanguage: normalizeOutputLanguage(effectiveLanguage.catalogLanguage),
    maxContextChars:
      overrides.maxContextChars ?? snapshot.llm.maxContextChars ?? DEFAULT_MAX_CONTEXT_CHARS,
    requestTimeoutMs:
      overrides.requestTimeoutMs ?? snapshot.llm.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    apiKey
  };
}
