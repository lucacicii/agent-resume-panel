/**
 * Fuzzy project-name matching for the sidebar's Projects section.
 *
 * The scoring intentionally mirrors the project dropdown in
 * media/sessionSearch.js (fuzzySubsequenceMatch, name weighted 2x over path).
 * That matcher lives inside a webview IIFE and cannot be imported by the
 * extension host bundle; project-name-filter.test.mjs pins the shared cases.
 */
export interface ProjectNameCandidate {
  /** Alias or display name shown in the sidebar. */
  name: string;
  projectPath: string;
  sessionCount?: number;
}

/** Empty query scores 1, substring 100, otherwise consecutive-run scoring. */
export function fuzzySubsequenceMatch(needle: string, haystack: string): number {
  const n = needle.toLowerCase();
  const h = haystack.toLowerCase();
  if (!n) {
    return 1;
  }
  if (h.includes(n)) {
    return 100;
  }
  let ni = 0;
  let score = 0;
  let prev = -2;
  for (let hi = 0; hi < h.length && ni < n.length; hi += 1) {
    if (h[hi] === n[ni]) {
      score += hi === prev + 1 ? 4 : 1;
      prev = hi;
      ni += 1;
    }
  }
  return ni === n.length ? score : 0;
}

/** Best of name (2x) and full path (1x); both sides are case-insensitive. */
export function scoreProjectNameMatch(
  query: string,
  candidate: Pick<ProjectNameCandidate, "name" | "projectPath">
): number {
  return Math.max(
    fuzzySubsequenceMatch(query, candidate.name) * 2,
    fuzzySubsequenceMatch(query, candidate.projectPath)
  );
}

/**
 * Sorted matches for a query. The caller owns the result cap and the page cut:
 * returning every match lets the caller report an accurate total.
 */
export function filterProjectNames<T>(
  query: string,
  items: readonly T[],
  pick: (item: T) => ProjectNameCandidate
): T[] {
  const trimmed = query.trim();
  if (!trimmed) {
    return [...items];
  }
  const scored: { item: T; score: number; sessionCount: number; index: number }[] = [];
  items.forEach((item, index) => {
    const candidate = pick(item);
    const score = scoreProjectNameMatch(trimmed, candidate);
    if (score > 0) {
      scored.push({
        item,
        score,
        sessionCount: candidate.sessionCount ?? 0,
        index
      });
    }
  });
  scored.sort(
    (a, b) => b.score - a.score || b.sessionCount - a.sessionCount || a.index - b.index
  );
  return scored.map((entry) => entry.item);
}
