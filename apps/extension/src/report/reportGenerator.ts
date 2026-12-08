import * as path from "node:path";
import * as vscode from "vscode";
import {
  entryIdForPeriod,
  legacyDesktopDbPath,
  listReportEntriesInRange,
  rangeForPeriod,
  reportLevelForPeriod,
  upsertReportEntry,
  type ReportEntry,
  type ReportPeriodType
} from "@agent-resume/core/extension";
import { AgentSession } from "../history/types";
import { loadSessionPreview } from "../history/preview";
import { loadRenameHomes } from "../history/rename/homes";
import { chatCompletion } from "../llm/client";
import { getLlmConfig } from "../llm/config";
import { languagePromptDirective, type LlmOutputLanguage } from "../llm/languages";
import { getCachedSummary } from "../llm/summaryCache";
import { formatTranscript, truncateTranscript } from "../llm/transcript";

export interface GeneratePeriodReportInput {
  context: vscode.ExtensionContext;
  catalogDbPath: string;
  panelHome: string;
  focusType: ReportPeriodType;
  focusKey: string;
  sessions: AgentSession[];
}

function projectDisplayName(projectPath: string): string {
  const trimmed = (projectPath || "").trim();
  if (!trimmed) {
    return "Workspace";
  }
  return path.basename(trimmed) || trimmed;
}

function buildSystemPrompt(focusType: ReportPeriodType, language: LlmOutputLanguage): string {
  const periodLabel = focusType === "day" ? "daily" : focusType === "week" ? "weekly" : "monthly";
  return [
    `You are a concise engineering work-report assistant. Write a clear, structured Markdown ${periodLabel} work report based strictly on the provided coding-agent sessions and sub-period digests.`,
    "Structure the report with:",
    "- A short executive overview (2-4 bullet points)",
    "- Key accomplishments grouped by project",
    "- Notable technical decisions, fixes, or open follow-ups (only if supported by the evidence)",
    "Rules:",
    "- Do not invent work that is not in the input.",
    "- Keep it scannable, concrete, and high-signal.",
    languagePromptDirective(language)
  ].join("\n");
}

async function buildSessionDigestLines(
  context: vscode.ExtensionContext,
  language: LlmOutputLanguage,
  sessions: AgentSession[],
  maxBudgetChars: number
): Promise<string[]> {
  const lines: string[] = [];
  let used = 0;
  const homes = loadRenameHomes();
  const perSessionFallbackLimit = Math.max(400, Math.min(1800, Math.floor(maxBudgetChars / Math.max(1, sessions.length))));

  for (const session of sessions) {
    if (used >= maxBudgetChars) {
      break;
    }
    const project = projectDisplayName(session.projectPath);
    const cached = await getCachedSummary(context, session, language);
    let detail = cached?.trim() || "";
    if (!detail && sessions.length <= 12) {
      try {
        const preview = await loadSessionPreview(session, homes);
        if (preview.messages.length > 0) {
          detail = truncateTranscript(formatTranscript(preview.messages.slice(-16)), perSessionFallbackLimit);
        }
      } catch {
        // Fall back to metadata-only line when transcript is unavailable.
      }
    }

    const header = `### [${project}] ${session.title} (${session.provider})`;
    const block = detail ? `${header}\n${detail}` : header;
    const remaining = maxBudgetChars - used;
    const clipped = block.length > remaining ? `${block.slice(0, Math.max(0, remaining - 3))}...` : block;
    lines.push(clipped);
    used += clipped.length + 2;
  }

  return lines;
}

export async function generatePeriodReport(input: GeneratePeriodReportInput): Promise<ReportEntry> {
  const { context, catalogDbPath, panelHome, focusType, focusKey, sessions } = input;
  const config = await getLlmConfig(context);
  if (!config) {
    throw new Error("LLM is not configured.");
  }

  const range = rangeForPeriod(focusType, focusKey);
  if (!range) {
    throw new Error(`Invalid report period: ${focusType}:${focusKey}`);
  }

  const budget = Math.max(4000, config.maxContextChars || 24000);
  const legacyDb = legacyDesktopDbPath(panelHome);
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
    const sessionBlocks = await buildSessionDigestLines(context, config.outputLanguage, sessions, remaining);
    if (sessionBlocks.length > 0) {
      sections.push(`# Sessions in ${focusKey} (${sessions.length} total)\n\n${sessionBlocks.join("\n\n")}`);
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

  const content = (
    await chatCompletion(
      config,
      [
        { role: "system", content: buildSystemPrompt(focusType, config.outputLanguage) },
        { role: "user", content: `Period: ${periodHeading}\n\n${sections.join("\n\n---\n\n")}` }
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
