import * as fs from "node:fs";
import * as path from "node:path";

export type ChangelogLanguage = "zh" | "en";

export interface ChangelogRelease {
  version: string;
  body: string;
}

const LANG_HEADINGS: Record<ChangelogLanguage, string> = {
  zh: "简体中文",
  en: "English"
};

export function resolveChangelogLanguage(locale: string): ChangelogLanguage {
  return locale.trim().toLowerCase().startsWith("zh") ? "zh" : "en";
}

function extractLanguageSection(changelog: string, language: ChangelogLanguage): string {
  const normalized = changelog.replace(/\r\n/g, "\n");
  const heading = LANG_HEADINGS[language];
  const escapedHeading = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = normalized.match(
    new RegExp(`(?:^|\\n)## ${escapedHeading}\\n([\\s\\S]*?)(?=\\n## [^\\n]+(?:\\n|$)|$)`)
  );
  return match?.[1] ?? "";
}

export function parseChangelogReleases(changelog: string, language: ChangelogLanguage): ChangelogRelease[] {
  const section = extractLanguageSection(changelog, language);
  if (!section) {
    return [];
  }
  const headingPattern = /^### \[([^\]]+)\](?:[^\n]*)$/gm;
  const matches = [...section.matchAll(headingPattern)];
  const releases: ChangelogRelease[] = [];
  for (let index = 0; index < matches.length; index += 1) {
    const version = matches[index][1].trim();
    if (!version || version.toLowerCase() === "unreleased") {
      continue;
    }
    const start = (matches[index].index ?? 0) + matches[index][0].length;
    const nextIndex = index + 1 < matches.length ? matches[index + 1].index ?? section.length : section.length;
    const body = section.slice(start, nextIndex).trim();
    if (body) {
      releases.push({ version, body });
    }
  }
  return releases;
}

function parseVersionCore(version: string): { core: number[]; prerelease: string } {
  const clean = version.trim().replace(/^v/i, "");
  const [corePart, ...prereleaseParts] = clean.split("-");
  const core = corePart.split(".").map((part) => {
    const parsed = Number.parseInt(part, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  });
  return { core, prerelease: prereleaseParts.join("-") };
}

export function compareVersions(left: string, right: string): number {
  const a = parseVersionCore(left);
  const b = parseVersionCore(right);
  const length = Math.max(a.core.length, b.core.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a.core[index] ?? 0) - (b.core[index] ?? 0);
    if (diff !== 0) {
      return diff > 0 ? 1 : -1;
    }
  }
  if (a.prerelease === b.prerelease) {
    return 0;
  }
  if (!a.prerelease) {
    return 1;
  }
  if (!b.prerelease) {
    return -1;
  }
  return a.prerelease.localeCompare(b.prerelease);
}

export function selectUpgradeReleases(
  changelog: string,
  currentVersion: string,
  lastSeenVersion: string | undefined,
  locale: string
): ChangelogRelease[] {
  const releases = parseChangelogReleases(changelog, resolveChangelogLanguage(locale));
  const current = currentVersion.trim();
  if (!current || !releases.some((release) => compareVersions(release.version, current) === 0)) {
    return [];
  }
  if (!lastSeenVersion || !lastSeenVersion.trim()) {
    return releases.filter((release) => compareVersions(release.version, current) === 0);
  }
  if (compareVersions(current, lastSeenVersion) <= 0) {
    return [];
  }
  return releases
    .filter(
      (release) =>
        compareVersions(release.version, lastSeenVersion) > 0 &&
        compareVersions(release.version, current) <= 0
    )
    .sort((left, right) => compareVersions(right.version, left.version));
}

export function changelogBodyToPlainText(body: string): string {
  return body
    .replace(/\r\n/g, "\n")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[-*]\s+/gm, "• ")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

export async function readBundledChangelog(extensionRoot: string): Promise<string | undefined> {
  try {
    return await fs.promises.readFile(path.join(extensionRoot, "CHANGELOG.md"), "utf8");
  } catch {
    return undefined;
  }
}
