import * as vscode from "vscode";

export type SectionKind =
  | "recentRoot"
  | "currentProjectRoot"
  | "favoritesRoot"
  | "projectsRoot"
  | "archivedRoot";

const STORAGE_KEY = "agentResume.sectionOrder";

const ALL_SECTIONS: SectionKind[] = [
  "recentRoot",
  "currentProjectRoot",
  "favoritesRoot",
  "projectsRoot",
  "archivedRoot"
];

export const DEFAULT_SECTION_ORDER: SectionKind[] = [...ALL_SECTIONS];

export function loadSectionOrder(context: vscode.ExtensionContext): SectionKind[] {
  const stored = context.globalState.get<string[]>(STORAGE_KEY, DEFAULT_SECTION_ORDER);
  return normalizeSectionOrder(stored);
}

export async function saveSectionOrder(
  context: vscode.ExtensionContext,
  order: SectionKind[]
): Promise<void> {
  await context.globalState.update(STORAGE_KEY, normalizeSectionOrder(order));
}

export function moveSection(order: SectionKind[], source: SectionKind, target: SectionKind): SectionKind[] {
  if (source === target) {
    return order;
  }

  const normalized = normalizeSectionOrder(order);
  const withoutSource = normalized.filter((kind) => kind !== source);
  const targetIndex = withoutSource.indexOf(target);
  if (targetIndex === -1) {
    return normalized;
  }

  withoutSource.splice(targetIndex, 0, source);
  return withoutSource;
}

function normalizeSectionOrder(order: string[]): SectionKind[] {
  const seen = new Set<SectionKind>();
  const output: SectionKind[] = [];

  for (const entry of order) {
    if (!isSectionKind(entry) || seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    output.push(entry);
  }

  for (const kind of ALL_SECTIONS) {
    if (!seen.has(kind)) {
      if (kind === "currentProjectRoot") {
        const favIndex = output.indexOf("favoritesRoot");
        if (favIndex !== -1) {
          output.splice(favIndex, 0, kind);
        } else {
          const recentIndex = output.indexOf("recentRoot");
          if (recentIndex !== -1) {
            output.splice(recentIndex + 1, 0, kind);
          } else {
            output.unshift(kind);
          }
        }
      } else {
        output.push(kind);
      }
    }
  }

  return output.length === ALL_SECTIONS.length ? output : [...DEFAULT_SECTION_ORDER];
}

function isSectionKind(value: string): value is SectionKind {
  return (
    value === "recentRoot" ||
    value === "currentProjectRoot" ||
    value === "favoritesRoot" ||
    value === "projectsRoot" ||
    value === "archivedRoot"
  );
}