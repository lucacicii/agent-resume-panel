import * as path from "node:path";
import { repairAndNormalizeOmpSessionFile } from "@agent-resume/core";
import type { AgentSession } from "../history";
import { findFilesBySuffix } from "../history/preview/fs";
import { loadRenameHomes } from "../history/rename/homes";

/** Best-effort repair and 256-byte title slot normalization before launching `omp -r`. */
export async function repairOmpSessionBeforeResume(session: AgentSession): Promise<void> {
  if (session.provider !== "omp") {
    return;
  }
  try {
    const ompHome = loadRenameHomes().homes.omp;
    if (!ompHome) {
      return;
    }
    const files = await findFilesBySuffix(path.join(ompHome, "sessions"), `${session.id}.jsonl`);
    await Promise.all(files.map((file) => repairAndNormalizeOmpSessionFile(file)));
  } catch {
    // Resume must proceed even when locating or repairing the transcript fails.
  }
}
