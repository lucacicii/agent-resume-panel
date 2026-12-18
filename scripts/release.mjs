#!/usr/bin/env node

// One-command release for Agent Resume Panel.
//
//   pnpm run release patch
//   pnpm run release 2.41.0 --dry-run
//
// Closes the two `### [Unreleased]` CHANGELOG blocks under the new version,
// bumps the manifest versions, runs the local checks, then commits, tags,
// pushes, and waits for the GitHub Actions release workflow.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const rootDir = path.resolve(import.meta.dirname, "..");
const CHANGELOG_PATH = "apps/extension/CHANGELOG.md";
const MANIFEST_PATHS = [
  "apps/extension/package.json",
  "apps/extension/manifest/base.openvsx.json",
  "apps/extension/manifest/base.marketplace.json"
];
const BRANCH = "develop";
const POLL_INTERVAL_MS = 15_000;
const DEFAULT_WAIT_MINUTES = 20;

export class ReleaseError extends Error {}

function fail(message) {
  throw new ReleaseError(message);
}

function step(title) {
  console.log(`\n=== ${title}`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.join(rootDir, file), "utf8"));
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: rootDir,
    stdio: options.capture ? "pipe" : "inherit",
    encoding: "utf8"
  });
  if (result.error) {
    fail(`Failed to run ${command}: ${result.error.message}`);
  }
  if (result.status !== 0 && !options.allowFail) {
    fail(`${command} ${args.join(" ")} exited with ${result.status}.`);
  }
  return result;
}

function capture(command, args) {
  const result = run(command, args, { capture: true, allowFail: true });
  if (result.status !== 0) {
    fail(`${command} ${args.join(" ")} failed:\n${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) {
    fail(`"${value}" is not an x.y.z version.`);
  }
  return match.slice(1).map(Number);
}

function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) {
      return left[i] - right[i];
    }
  }
  return 0;
}

export function resolveVersion(request, current) {
  const [major, minor, patch] = parseVersion(current);
  if (request === "patch") {
    return `${major}.${minor}.${patch + 1}`;
  }
  if (request === "minor") {
    return `${major}.${minor + 1}.0`;
  }
  if (request === "major") {
    return `${major + 1}.0.0`;
  }
  parseVersion(request);
  return request;
}

function trimBlankLines(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === "") {
    start += 1;
  }
  while (end > start && lines[end - 1].trim() === "") {
    end -= 1;
  }
  return lines.slice(start, end);
}

export function closeChangelog(text, version, expected = 2) {
  const lines = text.split("\n");
  const output = [];
  let closed = 0;
  let index = 0;

  while (index < lines.length) {
    if (lines[index] !== "### [Unreleased]") {
      output.push(lines[index]);
      index += 1;
      continue;
    }

    let next = index + 1;
    while (next < lines.length && !lines[next].startsWith("### [")) {
      next += 1;
    }
    const body = trimBlankLines(lines.slice(index + 1, next));
    if (body.length === 0) {
      fail(
        "A `### [Unreleased]` section in apps/extension/CHANGELOG.md is empty. " +
          "Write the user-facing release notes for both languages first."
      );
    }
    output.push("### [Unreleased]", "", `### [${version}]`, "", ...body);
    if (next < lines.length) {
      output.push("");
    }
    closed += 1;
    index = next;
  }

  if (closed !== expected) {
    fail(`Expected ${expected} \`### [Unreleased]\` sections in CHANGELOG.md, found ${closed}.`);
  }
  return output.join("\n");
}

export function bumpManifest(text, version, file = "manifest") {
  const next = text.replace(/"version":\s*"[^"]+"/, `"version": "${version}"`);
  if (next === text) {
    fail(`Could not rewrite the version in ${file}.`);
  }
  return next;
}

function assertCleanWorktree() {
  const status = capture("git", ["status", "--porcelain"]);
  if (status.length > 0) {
    fail(`Working tree is not clean:\n${status}\nCommit or stash your changes before releasing.`);
  }
}

function assertOnSyncedBranch() {
  const branch = capture("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch !== BRANCH) {
    fail(`Releases run from ${BRANCH}; you are on ${branch}.`);
  }
  run("git", ["fetch", "origin", BRANCH, "--quiet"]);
  const head = capture("git", ["rev-parse", "HEAD"]);
  const remote = capture("git", ["rev-parse", `origin/${BRANCH}`]);
  if (head !== remote) {
    fail(`Local ${BRANCH} is not in sync with origin/${BRANCH}. Pull or push first.`);
  }
}

function assertTagFree(tag) {
  const result = run("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], {
    capture: true,
    allowFail: true
  });
  if (result.status === 0) {
    fail(`Tag ${tag} already exists.`);
  }
}

function repositorySlug(pkg) {
  const repository = pkg.repository?.url ?? pkg.repository ?? "";
  return repository.match(/github\.com[/:](.+?)(?:\.git)?$/)?.[1];
}

function gitCredentialToken() {
  try {
    const output = spawnSync("git", ["credential", "fill"], {
      cwd: rootDir,
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"]
    }).stdout;
    return output?.match(/^password=(.+)$/m)?.[1]?.trim();
  } catch {
    return undefined;
  }
}

function githubToken() {
  return process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? gitCredentialToken();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollUntil(label, check, timeoutMinutes) {
  const deadline = Date.now() + timeoutMinutes * 60_000;
  let lastError = "";
  for (;;) {
    try {
      const value = await check();
      if (value) {
        console.log(`  ✓ ${label}`);
        return value;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() > deadline) {
      fail(`${label} did not appear within ${timeoutMinutes} minutes.${lastError ? `\n${lastError}` : ""}`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

async function waitForWorkflow(repo, token, tag, waitMinutes) {
  const sha = capture("git", ["rev-parse", "HEAD"]);
  const api = async (endpoint) => {
    const response = await fetch(`https://api.github.com${endpoint}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "agent-resume-panel-release"
      }
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`GitHub API ${endpoint} failed: ${response.status} ${text}`);
    }
    return text ? JSON.parse(text) : undefined;
  };

  const run = await pollUntil(
    `workflow run for ${tag}`,
    async () => {
      const data = await api(`/repos/${repo}/actions/runs?per_page=20`);
      return data.workflow_runs.find(
        (entry) =>
          entry.path === ".github/workflows/release.yml" &&
          (entry.head_branch === tag || entry.head_sha === sha)
      );
    },
    Math.min(waitMinutes, 5)
  );
  console.log(`  run ${run.id}: ${run.html_url}`);

  await pollUntil(
    `release workflow ${run.id}`,
    async () => {
      const current = await api(`/repos/${repo}/actions/runs/${run.id}`);
      if (current.status !== "completed") {
        return undefined;
      }
      if (current.conclusion !== "success") {
        fail(`Release workflow ${run.id} concluded with ${current.conclusion}: ${run.html_url}`);
      }
      return current;
    },
    waitMinutes
  );
}

async function verifyPublished(pkg, version, tag, repo, token) {
  const openVsxUrl = `https://open-vsx.org/api/${pkg.publisher}/${pkg.name}/${version}`;
  await pollUntil(
    `Open VSX ${version}`,
    async () => (await fetch(openVsxUrl)).status === 200,
    DEFAULT_WAIT_MINUTES
  );

  await pollUntil(
    `GitHub Release ${tag} with VSIX`,
    async () => {
      const response = await fetch(`https://api.github.com/repos/${repo}/releases/tags/${tag}`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "User-Agent": "agent-resume-panel-release"
        }
      });
      if (!response.ok) {
        return undefined;
      }
      const release = await response.json();
      return (
        !release.draft &&
        release.assets.some((asset) => asset.name.endsWith(".vsix") && asset.size > 0)
      );
    },
    DEFAULT_WAIT_MINUTES
  );
}

async function main() {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("--dry-run");
  const skipChecks = argv.includes("--skip-checks");
  const noWait = argv.includes("--no-wait");
  const target = argv.find((arg) => !arg.startsWith("--"));

  if (!target) {
    fail(
      "Usage: pnpm run release <x.y.z|patch|minor|major> " +
        "[--dry-run] [--skip-checks] [--no-wait]"
    );
  }

  const pkg = readJson(MANIFEST_PATHS[0]);
  const current = pkg.version;
  const version = resolveVersion(target, current);
  if (compareVersions(version, current) <= 0) {
    fail(`Target ${version} must be greater than the current version ${current}.`);
  }
  const tag = `v${version}`;

  step(`Release plan: ${current} → ${version}`);
  console.log(`  tag ${tag}, publisher ${pkg.publisher}, extension ${pkg.name}`);

  const changelog = fs.readFileSync(path.join(rootDir, CHANGELOG_PATH), "utf8");
  const nextChangelog = closeChangelog(changelog, version);
  const nextManifests = MANIFEST_PATHS.map((file) => ({
    file,
    next: bumpManifest(fs.readFileSync(path.join(rootDir, file), "utf8"), version, file)
  }));

  if (dryRun) {
    step("Dry run: no files written, nothing committed");
    for (const { file } of nextManifests) {
      console.log(`  would bump ${file}`);
    }
    console.log("  CHANGELOG.md: both [Unreleased] blocks closed");
    console.log("  would run: pnpm run check");
    console.log(`  would run: git commit -m "release: ${tag}" && git tag -a ${tag} && git push origin ${BRANCH} --follow-tags`);
    if (!noWait) {
      console.log("  would wait for the release workflow and verify Open VSX and the GitHub Release");
    }
    return;
  }

  for (const command of ["git", "pnpm", "node"]) {
    spawnSync(command, ["--version"], { stdio: "ignore" });
  }
  assertCleanWorktree();
  assertOnSyncedBranch();
  assertTagFree(tag);

  step("Writing version and changelog");
  fs.writeFileSync(path.join(rootDir, CHANGELOG_PATH), nextChangelog);
  for (const { file, next } of nextManifests) {
    fs.writeFileSync(path.join(rootDir, file), next);
  }

  if (!skipChecks) {
    step("Local checks");
    run("pnpm", ["run", "check"]);
  }

  step("Commit, tag and push");
  run("git", ["add", "--", CHANGELOG_PATH, ...MANIFEST_PATHS]);
  run("git", ["commit", "-m", `release: ${tag}`]);
  run("git", ["tag", "-a", tag, "-m", tag]);
  run("git", ["push", "origin", BRANCH, "--follow-tags"]);

  if (!noWait) {
    const repo = repositorySlug(pkg);
    const token = githubToken();
    if (repo && token) {
      step("Waiting for the release workflow");
      await waitForWorkflow(repo, token, tag, DEFAULT_WAIT_MINUTES);
      step("Verifying published artifacts");
      await verifyPublished(pkg, version, tag, repo, token);
    } else {
      console.log("\n  No GitHub token found; skipping workflow wait and artifact checks.");
    }
  }

  step(`Released ${tag}`);
  console.log(`  Open VSX:       https://open-vsx.org/extension/${pkg.publisher}/${pkg.name}`);
  console.log(`  GitHub Release: https://github.com/${repositorySlug(pkg)}/releases/tag/${tag}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    if (error instanceof ReleaseError) {
      console.error(`\n✖ ${error.message}`);
      process.exit(1);
    }
    throw error;
  }
}
