import type * as vscode from "vscode";
import { resolveUiLocale } from "../i18n";
import { getExtensionRoot } from "../util/extensionRoot";
import {
  changelogBodyToPlainText,
  compareVersions,
  parseChangelogReleases,
  readBundledChangelog,
  resolveChangelogLanguage,
  selectUpgradeReleases,
  type ChangelogRelease
} from "./releaseNotes";

const LAST_SEEN_VERSION_KEY = "agentResume.lastSeenVersion";

export interface SidebarWhatsNewRelease {
  version: string;
  body: string;
  markdown: string;
}

export interface SidebarWhatsNewNotice {
  version: string;
  releases: SidebarWhatsNewRelease[];
}

export interface PendingWhatsNewUpdate {
  version: string;
  notice: SidebarWhatsNewNotice;
}

function extensionVersion(context: vscode.ExtensionContext): string {
  const packageJson = context.extension.packageJSON as { version?: unknown } | undefined;
  return typeof packageJson?.version === "string" ? packageJson.version.trim() : "";
}

async function readChangelog(context: vscode.ExtensionContext): Promise<string | undefined> {
  if (!extensionVersion(context)) {
    return undefined;
  }
  return readBundledChangelog(getExtensionRoot());
}

function parseAllReleases(changelog: string): ChangelogRelease[] {
  return parseChangelogReleases(changelog, resolveChangelogLanguage(resolveUiLocale())).sort((left, right) =>
    compareVersions(right.version, left.version)
  );
}

function toSidebarNotice(releases: ChangelogRelease[], version?: string): SidebarWhatsNewNotice {
  return {
    version: version || releases[0].version,
    releases: releases.map((release) => ({
      version: release.version,
      body: changelogBodyToPlainText(release.body),
      markdown: release.body
    }))
  };
}

export async function loadUpdateNotice(
  context: vscode.ExtensionContext
): Promise<PendingWhatsNewUpdate | undefined> {
  const version = extensionVersion(context);
  if (!version) {
    return undefined;
  }
  const stored = context.globalState.get<string>(LAST_SEEN_VERSION_KEY);
  const lastSeen = typeof stored === "string" && stored.trim() ? stored.trim() : undefined;
  if (lastSeen) {
    const comparison = compareVersions(version, lastSeen);
    if (comparison <= 0) {
      if (comparison < 0) {
        await context.globalState.update(LAST_SEEN_VERSION_KEY, version);
      }
      return undefined;
    }
  }

  const changelog = await readChangelog(context);
  const releases = changelog
    ? selectUpgradeReleases(changelog, version, lastSeen, resolveUiLocale())
    : [];
  if (!releases.length) {
    await context.globalState.update(LAST_SEEN_VERSION_KEY, version);
    return undefined;
  }
  const allReleases = parseAllReleases(changelog ?? "");
  return { version, notice: toSidebarNotice(allReleases.length ? allReleases : releases, version) };
}

export async function markWhatsNewShown(
  context: vscode.ExtensionContext,
  version: string
): Promise<void> {
  await context.globalState.update(LAST_SEEN_VERSION_KEY, version);
}

export async function loadCurrentWhatsNewNotice(
  context: vscode.ExtensionContext
): Promise<SidebarWhatsNewNotice | undefined> {
  const changelog = await readChangelog(context);
  if (!changelog) {
    return undefined;
  }
  const releases = parseAllReleases(changelog);
  return releases.length ? toSidebarNotice(releases, extensionVersion(context)) : undefined;
}
