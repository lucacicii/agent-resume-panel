import * as path from "node:path";
import type { AgentSession } from "../history";
import type { ProjectNode } from "./sessionTree";

export interface FavoriteProjectGroup {
  projectPath: string;
  sessions: AgentSession[];
  favorited?: boolean;
}

export function collectFavoriteProjectNodes<T extends { projectPath: string }>(
  favoritePaths: string[],
  groups: T[],
  isExactFavorite: (group: T, favoritePath: string) => boolean,
  toNode: (group: T) => ProjectNode,
  shouldIncludeEmptyFavorite?: (favoritePath: string) => boolean
): ProjectNode[] {
  const collected: ProjectNode[] = [];
  const seenFavorites = new Set<string>();
  const seenGroups = new Set<string>();
  for (const rawFavoritePath of favoritePaths) {
    const favoritePath = path.resolve(rawFavoritePath);
    const normFavorite = normalizeComparePath(favoritePath);
    if (seenFavorites.has(normFavorite)) {
      continue;
    }
    seenFavorites.add(normFavorite);
    const matched = groups.filter((group) => isExactFavorite(group, favoritePath));
    for (const group of matched) {
      const norm = normalizeComparePath(group.projectPath);
      if (seenGroups.has(norm)) {
        continue;
      }
      seenGroups.add(norm);
      collected.push(toNode(group));
    }
    const includeEmptyFavorite =
      !shouldIncludeEmptyFavorite || shouldIncludeEmptyFavorite(favoritePath);
    if (matched.length === 0 && includeEmptyFavorite) {
      collected.push({
        kind: "project",
        projectPath: favoritePath,
        groupKey: `favorite:${favoriteTreeItemId(favoritePath)}`,
        sessionCount: 0,
        sessions: [],
        favorited: true
      });
    }
  }
  return collected;
}

export function buildFavoriteProjectNodes(
  favoritePaths: string[],
  groups: FavoriteProjectGroup[],
  isExactFavorite: (group: FavoriteProjectGroup, favoritePath: string) => boolean
): ProjectNode[] {
  return collectFavoriteProjectNodes(favoritePaths, groups, isExactFavorite, (group) => ({
    kind: "project" as const,
    projectPath: group.projectPath,
    groupKey: `favorite:${favoriteTreeItemId(group.projectPath)}`,
    sessions: group.sessions,
    favorited: group.favorited
  }));
}

function favoriteTreeItemId(projectPath: string): string {
  return `agentResume.project:${path.resolve(projectPath)}`;
}

const CASE_INSENSITIVE_PATH = process.platform === "win32" || process.platform === "darwin";

function normalizeComparePath(dir: string): string {
  const resolved = path.resolve(dir);
  const fsRoot = path.parse(resolved).root;
  const trimmed = resolved !== fsRoot && resolved.endsWith(path.sep) ? resolved.slice(0, -1) : resolved;
  return CASE_INSENSITIVE_PATH ? trimmed.toLowerCase() : trimmed;
}
