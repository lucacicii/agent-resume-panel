import * as vscode from "vscode";
import {
  formatTranscript,
  generatePeriodReport as generateCorePeriodReport,
  truncateTranscript,
  type ReportEntry,
  type ReportFormatConfig
} from "@agent-resume/core/extension";
import type { AgentSession } from "../history/types";
import { loadSessionPreview } from "../history/preview";
import { loadRenameHomes } from "../history/rename/homes";
import { getLlmConfig } from "../llm/config";

export interface GeneratePeriodReportInput {
  context: vscode.ExtensionContext;
  catalogDbPath: string;
  panelHome: string;
  focusType: "day" | "week" | "month";
  focusKey: string;
  sessions: AgentSession[];
  formatConfig?: ReportFormatConfig;
}

export async function generatePeriodReport(input: GeneratePeriodReportInput): Promise<ReportEntry> {
  const llmConfig = await getLlmConfig(input.context);
  if (!llmConfig) {
    throw new Error("LLM is not configured.");
  }
  const homes = loadRenameHomes();
  return generateCorePeriodReport({
    catalogDbPath: input.catalogDbPath,
    panelHome: input.panelHome,
    focusType: input.focusType,
    focusKey: input.focusKey,
    sessions: input.sessions,
    llmConfig,
    formatConfig: input.formatConfig,
    resolveSessionDigest: async (session, _language, maxChars) => {
      const preview = await loadSessionPreview(session as AgentSession, homes, {
        panelHome: input.panelHome,
        dbPath: input.catalogDbPath
      });
      if (preview.messages.length === 0) {
        return "";
      }
      return truncateTranscript(formatTranscript(preview.messages.slice(-16)), maxChars);
    }
  });
}
