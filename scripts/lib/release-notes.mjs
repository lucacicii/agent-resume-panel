import fs from "node:fs";
import path from "node:path";

export const repoRoot = path.join(import.meta.dirname, "..", "..");
export const changelogPath = path.join(repoRoot, "apps/extension/CHANGELOG.md");
export const manifestPath = path.join(repoRoot, "apps/extension/package.json");

export const LANG_HEADINGS = { en: "English", zh: "简体中文" };

export function readManifest() {
  return JSON.parse(fs.readFileSync(manifestPath, "utf8"));
}

export function readChangelog() {
  return fs.readFileSync(changelogPath, "utf8");
}

export function repositorySlug(pkg) {
  const repository = pkg.repository?.url ?? pkg.repository ?? "";
  return repository.match(/github\.com[/:](.+?)(?:\.git)?$/)?.[1];
}

export function extractReleaseNotes({ changelog, version, lang = "en", compareFrom, slug }) {
  const heading = LANG_HEADINGS[lang];
  if (!heading) {
    throw new Error(`Unknown --lang=${lang}. Expected en or zh.`);
  }
  const cleanVersion = version.replace(/^v/, "");

  const sectionStart = changelog.indexOf(`\n## ${heading}\n`);
  if (sectionStart === -1) {
    throw new Error(`CHANGELOG.md has no "## ${heading}" section.`);
  }
  const sectionEnd = changelog.slice(sectionStart + 1).search(/\n## [^\n]/);
  const section =
    sectionEnd === -1
      ? changelog.slice(sectionStart)
      : changelog.slice(sectionStart, sectionStart + 1 + sectionEnd);

  const match = section.match(
    new RegExp(`\\n### \\[${cleanVersion.replace(/\./g, "\\.")}\\]\\n([\\s\\S]*?)(?=\\n### \\[|$)`)
  );
  if (!match) {
    throw new Error(`CHANGELOG.md "${heading}" has no entry for ${cleanVersion}.`);
  }

  // Keep `####` groups as bold lines so the notes read the same on GitHub,
  // the Marketplace, and a terminal.
  const body = match[1]
    .trim()
    .split("\n")
    .map((line) => line.replace(/^#### (.+)$/, "**$1**"))
    .join("\n");

  return compareFrom && slug
    ? `${body}\n\n**Full Changelog**: https://github.com/${slug}/compare/${compareFrom}...v${cleanVersion}`
    : body;
}
