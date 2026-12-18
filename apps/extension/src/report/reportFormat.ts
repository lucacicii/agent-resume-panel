import type { ReportPeriodType } from "@agent-resume/core/extension";

export type ReportFormatPreset = "default" | "concise" | "detailed" | "executive" | "custom";

export interface ReportFormatConfig {
  preset: ReportFormatPreset;
  customFormat: string;
}

export const REPORT_FORMAT_PRESETS: readonly ReportFormatPreset[] = [
  "default",
  "concise",
  "detailed",
  "executive",
  "custom"
];

export const REPORT_FORMAT_TEMPLATES: Record<Exclude<ReportFormatPreset, "custom">, string> = {
  default: [
    "Structure the report with:",
    "- A short executive overview (2-4 bullet points)",
    "- Key accomplishments grouped by project (## <Project Name>)",
    "- Notable technical decisions, fixes, or open follow-ups (only if supported by the evidence)"
  ].join("\n"),
  concise: [
    "Structure the report as a compact standup-style Markdown summary:",
    "- ## Completed: short concrete bullets prefixed with `[Project]`",
    "- ## Fixes & Decisions: one-line items (omit this section if none)",
    "- ## Next / Open: only include items explicitly mentioned in the input"
  ].join("\n"),
  detailed: [
    "Structure the report as a thorough engineering digest:",
    "- ## Overview: key themes and overall scope",
    "- ## Project Breakdown: use `### <Project>` subsections detailing concrete changes, files/components, and outcomes",
    "- ## Technical Decisions & Fixes: root causes, trade-offs, and solutions",
    "- ## Risks & Follow-ups: open items, blockers, and next actions"
  ].join("\n"),
  executive: [
    "Structure the report as a stakeholder / manager update:",
    "- ## Highlights & Impact: top 3 outcomes framed in clear product/engineering impact terms",
    "- ## Workstream Progress: a Markdown table with columns `| Area | Status | Key Outcome |`",
    "- ## Upcoming Priorities: next focus areas supported by the evidence"
  ].join("\n")
};

const MAX_CUSTOM_FORMAT_CHARS = 8000;

export function normalizeReportFormatConfig(
  input?: { preset?: string; customFormat?: string } | null
): ReportFormatConfig {
  const rawPreset = typeof input?.preset === "string" ? input.preset.trim() : "";
  const preset: ReportFormatPreset = (REPORT_FORMAT_PRESETS as readonly string[]).includes(rawPreset)
    ? (rawPreset as ReportFormatPreset)
    : "default";
  const rawCustom = typeof input?.customFormat === "string" ? input.customFormat.trim() : "";
  const customFormat =
    rawCustom.length > MAX_CUSTOM_FORMAT_CHARS
      ? rawCustom.slice(0, MAX_CUSTOM_FORMAT_CHARS)
      : rawCustom;
  return { preset, customFormat };
}

export function resolveReportFormatInstructions(config: ReportFormatConfig): string {
  if (config.preset === "custom" && config.customFormat.trim()) {
    return config.customFormat.trim();
  }
  const key = config.preset === "custom" ? "default" : config.preset;
  return REPORT_FORMAT_TEMPLATES[key];
}

export function buildReportSystemPrompt(
  focusType: ReportPeriodType,
  languageDirective: string,
  formatConfig?: ReportFormatConfig
): string {
  const periodLabel = focusType === "day" ? "daily" : focusType === "week" ? "weekly" : "monthly";
  const normalized = normalizeReportFormatConfig(formatConfig);
  const instructions = resolveReportFormatInstructions(normalized);
  const isCustom = normalized.preset === "custom" && normalized.customFormat.length > 0;

  return [
    `You are a concise engineering work-report assistant. Write a clear, structured Markdown ${periodLabel} work report based strictly on the provided coding-agent sessions and sub-period digests.`,
    isCustom ? "Follow this user-defined output format and structure strictly:" : "",
    instructions,
    "Rules:",
    "- Do not invent work that is not in the input.",
    "- Treat archived sessions as completed or filed-away work that still counts toward the period's accomplishments.",
    "- Keep it scannable, concrete, and high-signal.",
    languageDirective
  ]
    .filter(Boolean)
    .join("\n");
}
