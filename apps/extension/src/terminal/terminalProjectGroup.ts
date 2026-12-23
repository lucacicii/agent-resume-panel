import * as path from "node:path";
import { expandPortableKey } from "@agent-resume/core/extension";
import { runSqliteReadOnlyJson } from "../history/sqlite";
import { expandHome } from "../history/pathUtils";
import { formatProjectLabel } from "../projects/projectAliases";

export interface TerminalProjectGroupInfo {
  key: string;
  label: string;
  path: string;
}

export interface TerminalProjectPathCandidate {
  path: string;
  absorbed?: boolean;
}

export interface TerminalProjectCandidate {
  projectId: string;
  alias?: string;
  hidden?: boolean;
  paths: TerminalProjectPathCandidate[];
}

interface ProjectRow {
  project_id?: string | null;
  portable_key?: string | null;
  alias?: string | null;
  hidden?: number | null;
  absorbed_keys?: string | null;
}

interface LocalPathRow {
  project_id?: string | null;
  absolute_path?: string | null;
}

const CASE_INSENSITIVE_PATHS = process.platform === "darwin" || process.platform === "win32";

function normalizeAbsolutePath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) {
    return "";
  }
  return path.resolve(expandHome(trimmed));
}

function comparisonPathKey(input: string): string {
  const normalized = normalizeAbsolutePath(input);
  if (!normalized) {
    return "";
  }
  const root = path.parse(normalized).root;
  const stripped = normalized.length > root.length ? normalized.replace(/[\\/]+$/, "") : normalized;
  return CASE_INSENSITIVE_PATHS ? stripped.toLowerCase() : stripped;
}

function isPathWithin(targetKey: string, baseKey: string): boolean {
  if (targetKey === baseKey) {
    return true;
  }
  return targetKey.startsWith(baseKey.endsWith(path.sep) ? baseKey : `${baseKey}${path.sep}`);
}

function parseAbsorbedKeys(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((key): key is string => typeof key === "string" && key.trim().length > 0);
  }
  if (typeof raw !== "string" || !raw.trim()) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((key): key is string => typeof key === "string" && key.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

/**
 * Resolve a terminal working directory to the catalog project that owns it.
 * Longest matching path wins; absorbed project paths still map to their
 * surviving project but never outrank another project's primary path.
 */
export function matchTerminalProjectGroup(
  projectPath: string,
  candidates: TerminalProjectCandidate[]
): TerminalProjectGroupInfo | undefined {
  const targetKey = comparisonPathKey(projectPath);
  if (!targetKey) {
    return undefined;
  }

  interface RankedMatch {
    candidate: TerminalProjectCandidate;
    matchLen: number;
    primaryMatch?: { path: string; matchLen: number };
    absorbedMatch?: { path: string; matchLen: number };
  }

  let best: RankedMatch | undefined;
  for (const candidate of candidates) {
    const projectId = typeof candidate.projectId === "string" ? candidate.projectId.trim() : "";
    if (!projectId || !Array.isArray(candidate.paths)) {
      continue;
    }
    let primaryMatch: { path: string; matchLen: number } | undefined;
    let absorbedMatch: { path: string; matchLen: number } | undefined;
    const seen = new Set<string>();
    for (const entry of candidate.paths) {
      const rawPath = typeof entry?.path === "string" ? entry.path : "";
      const normalized = normalizeAbsolutePath(rawPath);
      const key = comparisonPathKey(rawPath);
      if (!normalized || !key) {
        continue;
      }
      const absorbed = Boolean(entry.absorbed);
      const dedupeKey = `${absorbed ? "absorbed" : "primary"}\0${key}`;
      if (seen.has(dedupeKey) || !isPathWithin(targetKey, key)) {
        continue;
      }
      seen.add(dedupeKey);
      const match = { path: normalized, matchLen: key.length };
      if (absorbed) {
        if (!absorbedMatch || match.matchLen > absorbedMatch.matchLen) {
          absorbedMatch = match;
        }
      } else if (!primaryMatch || match.matchLen > primaryMatch.matchLen) {
        primaryMatch = match;
      }
    }
    const matchLen = Math.max(primaryMatch?.matchLen ?? 0, absorbedMatch?.matchLen ?? 0);
    if (!matchLen) {
      continue;
    }
    const ranked: RankedMatch = { candidate, matchLen, primaryMatch, absorbedMatch };
    if (!best || isBetterMatch(ranked, best)) {
      best = ranked;
    }
  }

  if (!best) {
    return undefined;
  }
  const displayMatch = best.primaryMatch ?? best.absorbedMatch;
  if (!displayMatch) {
    return undefined;
  }
  return {
    key: `id:${best.candidate.projectId.trim()}`,
    label: formatProjectLabel(displayMatch.path, best.candidate.alias),
    path: displayMatch.path
  };
}

function isBetterMatch(next: {
  candidate: TerminalProjectCandidate;
  matchLen: number;
  primaryMatch?: { matchLen: number };
  absorbedMatch?: { matchLen: number };
}, current: {
  candidate: TerminalProjectCandidate;
  matchLen: number;
  primaryMatch?: { matchLen: number };
  absorbedMatch?: { matchLen: number };
}): boolean {
  if (next.matchLen !== current.matchLen) {
    return next.matchLen > current.matchLen;
  }
  const nextAbsorbed = (next.absorbedMatch?.matchLen ?? 0) > (next.primaryMatch?.matchLen ?? 0);
  const currentAbsorbed = (current.absorbedMatch?.matchLen ?? 0) > (current.primaryMatch?.matchLen ?? 0);
  if (nextAbsorbed !== currentAbsorbed) {
    return !nextAbsorbed;
  }
  const nextHidden = next.candidate.hidden ? 1 : 0;
  const currentHidden = current.candidate.hidden ? 1 : 0;
  if (nextHidden !== currentHidden) {
    return nextHidden < currentHidden;
  }
  return next.candidate.projectId.trim().localeCompare(current.candidate.projectId.trim()) < 0;
}

async function loadTerminalProjectCandidates(dbPath: string): Promise<TerminalProjectCandidate[]> {
  const [projectRows, localRows] = await Promise.all([
    runSqliteReadOnlyJson<ProjectRow>(
      dbPath,
      "SELECT project_id, portable_key, alias, hidden, absorbed_keys FROM projects;"
    ),
    runSqliteReadOnlyJson<LocalPathRow>(
      dbPath,
      "SELECT project_id, absolute_path FROM project_local_paths;"
    ).catch((): LocalPathRow[] => [])
  ]);

  const byId = new Map<string, TerminalProjectCandidate>();
  for (const row of projectRows) {
    const projectId = typeof row.project_id === "string" ? row.project_id.trim() : "";
    if (!projectId) {
      continue;
    }
    const paths: TerminalProjectPathCandidate[] = [];
    const portableKey = typeof row.portable_key === "string" ? row.portable_key.trim() : "";
    if (portableKey) {
      paths.push({ path: expandPortableKey(portableKey) });
    }
    for (const absorbedKey of parseAbsorbedKeys(row.absorbed_keys)) {
      if (absorbedKey.trim() && absorbedKey.trim() !== portableKey) {
        paths.push({ path: expandPortableKey(absorbedKey.trim()), absorbed: true });
      }
    }
    byId.set(projectId, {
      projectId,
      alias: typeof row.alias === "string" ? row.alias : "",
      hidden: Number(row.hidden) === 1,
      paths
    });
  }
  for (const row of localRows) {
    const projectId = typeof row.project_id === "string" ? row.project_id.trim() : "";
    const absolutePath = typeof row.absolute_path === "string" ? row.absolute_path.trim() : "";
    const candidate = projectId ? byId.get(projectId) : undefined;
    if (candidate && absolutePath) {
      candidate.paths.push({ path: absolutePath });
    }
  }
  return Array.from(byId.values());
}

export function explicitTerminalTransferGroupKey(source: unknown): string | undefined {
  if (!source || typeof source !== "object" || !("terminalGroupKey" in source)) {
    return undefined;
  }
  const value = source.terminalGroupKey;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export async function resolveTerminalProjectGroup(
  dbPath: string,
  projectPath: string
): Promise<TerminalProjectGroupInfo | undefined> {
  try {
    const candidates = await loadTerminalProjectCandidates(dbPath);
    return matchTerminalProjectGroup(projectPath, candidates);
  } catch {
    return undefined;
  }
}
