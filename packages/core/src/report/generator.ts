import * as path from "node:path";
import { getSessionSummaryFromCatalog } from "../catalog/queries";
import type { AgentSession } from "../catalog/types";
import { chatCompletion } from "../llm/client";
import { readPanelSettingsSnapshot, resolvePanelLlmConfig, type LlmConfig } from "../llm/config";
import { languagePromptDirective, type LlmOutputLanguage } from "../llm/languages";
import { rangeForPeriod, entryIdForPeriod, reportLevelForPeriod, type ReportPeriodType } from "./calendar";
import {
  buildReportSystemPrompt,
  normalizeReportFormatConfig,
  type ReportFormatConfig
} from "./format";
import type { ReportEntry } from "./schema";
import {
  legacyDesktopDbPath,
  listReportEntriesInRange,
  listSessionsInRange,
  upsertReportEntry
} from "./store";

export type SessionDigestResolver = (
  session: AgentSession,
  language: LlmOutputLanguage,
  maxChars: number
) => Promise<string | undefined>;

export interface GeneratePeriodReportInput {
  catalogDbPath: string;
  panelHome?: string;
  legacyDesktopDbPath?: string;
  focusType: ReportPeriodType;
  focusKey: string;
  /** Defaults to catalog sessions updated in the period. */
  sessions?: AgentSession[];
  /** Defaults to panel settings + env when panelHome is provided. */
  llmConfig?: LlmConfig;
  formatConfig?: ReportFormatConfig;
  /** Optional transcript fallback used when a session has no cached summary. */
  resolveSessionDigest?: SessionDigestResolver;
}

function projectDisplayName(projectPath: string): string {
  const trimmed = (projectPath || "").trim();
  if (!trimmed) {
    return "Workspace";
  }
  return path.basename(trimmed) || trimmed;
}

async function buildSessionDigestLines(
  input: GeneratePeriodReportInput,
  language: LlmOutputLanguage,
  sessions: AgentSession[],
  maxBudgetChars: number
): Promise<string[]> {
  const lines: string[] = [];
  let used = 0;
  const perSessionLimit = Math.max(
    400,
    Math.min(1800, Math.floor(maxBudgetChars / Math.max(1, sessions.length)))
  );

  for (const session of sessions) {
    if (used >= maxBudgetChars) {
      break;
    }
    const project = projectDisplayName(session.projectPath);
    const cached = await getSessionSummaryFromCatalog(
      input.catalogDbPath,
      session.provider,
      session.id,
      language
    );
    let detail = cached?.trim() || "";
    if (!detail && sessions.length <= 12 && input.resolveSessionDigest) {
      try {
        detail = (await input.resolveSessionDigest(session, language, perSessionLimit))?.trim() || "";
      } catch {
        // Fall back to metadata-only line when transcript is unavailable.
      }
    }

    const archivedTag = session.archived || session.panelArchived ? ", archived" : "";
    const header = `### [${project}] ${session.title} (${session.provider}${archivedTag})`;
    const block = detail ? `${header}\n${detail}` : header;
    const remaining = maxBudgetChars - used;
    const clipped = block.length > remaining ? `${block.slice(0, Math.max(0, remaining - 3))}...` : block;
    lines.push(clipped);
    used += clipped.length + 2;
  }

  return lines;
}

export async function generatePeriodReport(
  input: GeneratePeriodReportInput
): Promise<ReportEntry> {
  const { catalogDbPath, panelHome, focusType, focusKey } = input;
  const config =
    input.llmConfig ??
    (panelHome ? resolvePanelLlmConfig({ panelHome }) : undefined);
  if (!config) {
    throw new Error("LLM is not configured.");
  }

  const range = rangeForPeriod(focusType, focusKey);
  if (!range) {
    throw new Error(`Invalid report period: ${focusType}:${focusKey}`);
  }

  const sessions =
    input.sessions ?? (await listSessionsInRange(catalogDbPath, range.fromMs, range.toMs));
  const budget = Math.max(4000, config.maxContextChars || 24000);
  const legacyDb =
    input.legacyDesktopDbPath ?? (panelHome ? legacyDesktopDbPath(panelHome) : undefined);
  const sections: string[] = [];
  let remaining = budget;

  if (focusType === "week" || focusType === "month") {
    const subLevel = focusType === "week" ? "daily" : "weekly";
    const subEntries = await listReportEntriesInRange(catalogDbPath, range.fromMs, range.toMs, {
      level: subLevel,
      legacyDesktopDbPath: legacyDb
    });
    if (subEntries.length > 0) {
      const subChunks: string[] = [];
      for (const sub of subEntries) {
        if (remaining <= 500) break;
        const text = `## ${sub.title || sub.id}\n${sub.content.trim()}`;
        const clipped = text.length > remaining ? `${text.slice(0, remaining - 3)}...` : text;
        subChunks.push(clipped);
        remaining -= clipped.length + 2;
      }
      if (subChunks.length > 0) {
        sections.push(`# Existing ${subLevel} reports\n\n${subChunks.join("\n\n")}`);
      }
    }
  }

  if (sessions.length > 0 && remaining > 500) {
    const sessionBlocks = await buildSessionDigestLines(input, config.outputLanguage, sessions, remaining);
    if (sessionBlocks.length > 0) {
      sections.push(
        `# Sessions in ${focusKey} (${sessions.length} total)\n\n${sessionBlocks.join("\n\n")}`
      );
    }
  }

  if (sections.length === 0) {
    throw new Error(`No sessions or sub-reports found for ${focusKey}.`);
  }

  const periodHeading =
    focusType === "day"
      ? `Daily Report (${focusKey})`
      : focusType === "week"
        ? `Weekly Report (${focusKey})`
        : `Monthly Report (${focusKey})`;

  let resolvedFormat = input.formatConfig;
  if (!resolvedFormat) {
    try {
      resolvedFormat = normalizeReportFormatConfig(
        panelHome ? readPanelSettingsSnapshot(panelHome).report : undefined
      );
    } catch {
      resolvedFormat = normalizeReportFormatConfig();
    }
  }

  const content = (
    await chatCompletion(
      config,
      [
        {
          role: "system",
          content: buildReportSystemPrompt(
            focusType,
            languagePromptDirective(config.outputLanguage),
            resolvedFormat
          )
        },
        {
          role: "user",
          content: `Period: ${periodHeading}\n\n${sections.join("\n\n---\n\n")}`
        }
      ],
      4000
    )
  ).trim();

  const entry: ReportEntry = {
    id: entryIdForPeriod(focusType, focusKey),
    level: reportLevelForPeriod(focusType),
    periodStartMs: range.fromMs,
    periodEndMs: range.toMs,
    title: periodHeading,
    content,
    createdAtMs: Date.now()
  };

  await upsertReportEntry(catalogDbPath, entry);
  return entry;
}
