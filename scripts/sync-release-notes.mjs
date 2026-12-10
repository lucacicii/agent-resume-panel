#!/usr/bin/env node

// Synchronizes an existing GitHub Release body with the extension changelog.
// Use after correcting a released changelog entry; publishing a new version is
// not required to fix the release page.

import { execFileSync } from "node:child_process";
import {
  extractReleaseNotes,
  readChangelog,
  readManifest,
  repositorySlug
} from "./lib/release-notes.mjs";

const VALUE_FLAGS = new Set(["--lang", "--repo", "--compare-from"]);
const options = { dryRun: false };
const positionals = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--dry-run") {
    options.dryRun = true;
  } else if (VALUE_FLAGS.has(arg)) {
    options[arg.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = argv[++i];
  } else if (arg.startsWith("--")) {
    throw new Error(`Unknown flag: ${arg}`);
  } else {
    positionals.push(arg);
  }
}

function gitCredentialToken() {
  try {
    const output = execFileSync("git", ["credential", "fill"], {
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"]
    });
    return output.match(/^password=(.+)$/m)?.[1]?.trim();
  } catch {
    return undefined;
  }
}

async function main() {
  const pkg = readManifest();
  const version = (positionals[0] ?? pkg.version).replace(/^v/, "");
  const tag = `v${version}`;
  const repo = options.repo ?? repositorySlug(pkg);
  if (!repo) {
    throw new Error("Cannot determine the GitHub repository; pass --repo owner/name.");
  }

  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? gitCredentialToken();
  if (!token) {
    throw new Error("No GitHub token found. Set GITHUB_TOKEN/GH_TOKEN or sign in with git.");
  }

  const api = async (endpoint, init = {}) => {
    const response = await fetch(`https://api.github.com${endpoint}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "agent-resume-panel-release-notes",
        ...(init.body ? { "Content-Type": "application/json" } : {})
      }
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`GitHub API ${init.method ?? "GET"} ${endpoint} failed: ${response.status} ${text}`);
    }
    return text ? JSON.parse(text) : undefined;
  };

  const release = await api(`/repos/${repo}/releases/tags/${tag}`);
  const existingCompareFrom = release.body?.match(/\/compare\/([^/\s]+)\.\.\.v?[\d.]+/)?.[1];
  const notes = extractReleaseNotes({
    changelog: readChangelog(),
    version,
    lang: options.lang ?? "en",
    compareFrom: options.compareFrom ?? existingCompareFrom,
    slug: repo
  });

  if (options.dryRun) {
    process.stderr.write(`Would update ${release.html_url} (${tag}).\n`);
    process.stdout.write(`${notes}\n`);
    return;
  }

  const updated = await api(`/repos/${repo}/releases/${release.id}`, {
    method: "PATCH",
    body: JSON.stringify({ body: notes })
  });
  console.log(`Updated ${updated.html_url} (${tag}, ${options.lang ?? "en"}).`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
