#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXTENSION_BUNDLE_MARKER } from "./bundle-marker.mjs";
import { packageVsix } from "./vsix-output.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.join(scriptDir, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(extensionRoot, "package.json"), "utf8"));

if (!fs.existsSync(path.join(extensionRoot, "out", "extension.js"))) {
  throw new Error("Missing out/extension.js — run pnpm run compile first.");
}

const vsixPath = packageVsix(`${pkg.name}-${pkg.version}.test.vsix`);
const tempRoot = await mkdtemp(path.join(tmpdir(), "agent-resume-vsix-test-"));

try {
  execFileSync("unzip", ["-q", vsixPath, "-d", tempRoot], { stdio: "pipe" });
  const extRoot = path.join(tempRoot, "extension");

  // The extension main entry ships as the single esbuild bundle; mcp-server.cjs
  // and arp-acp.cjs are separate prebuilt bundles. Nothing else from out/ ships.
  const stagedOut = fs.readdirSync(path.join(extRoot, "out")).sort();
  assert.deepEqual(stagedOut, ["arp-acp.cjs", "extension.js", "mcp-server.cjs"], "out/ must ship exactly the three bundles");

  const bundledEntry = fs.readFileSync(path.join(extRoot, "out", "extension.js"), "utf8");
  assert.ok(
    bundledEntry.startsWith(EXTENSION_BUNDLE_MARKER),
    "out/extension.js must be the esbuild bundle (bundler marker missing)"
  );

  for (const inlined of ["@agent-resume", "@agentclientprotocol/sdk", "zod"]) {
    assert.ok(
      !fs.existsSync(path.join(extRoot, "node_modules", ...inlined.split("/"))),
      `VSIX must not ship inlined package ${inlined}`
    );
  }

  for (const dependency of ["dompurify", "marked"]) {
    const dependencyPath = path.join(extRoot, "node_modules", ...dependency.split("/"));
    assert.ok(fs.existsSync(dependencyPath), `VSIX must contain runtime dependency ${dependency}`);
  }

  for (const vendorFile of [
    "mermaid.min.js",
    "chart.umd.min.js",
    "panzoom.min.js",
    "katex.min.js",
    "katex.min.css",
    "highlight.min.js",
    "restty.esm.js"
  ]) {
    const vendorPath = path.join(extRoot, "vendor", vendorFile);
    assert.ok(fs.existsSync(vendorPath), `VSIX must contain vendor/${vendorFile}`);
    assert.ok(fs.statSync(vendorPath).size > 0, `VSIX vendor/${vendorFile} must not be empty`);
  }
  const vendorFontsDir = path.join(extRoot, "vendor", "fonts");
  assert.ok(fs.existsSync(vendorFontsDir), "VSIX must contain vendor/fonts/");
  const woff2Files = fs.readdirSync(vendorFontsDir).filter((f) => f.endsWith(".woff2"));
  assert.ok(woff2Files.length > 0, "VSIX vendor/fonts/ must contain .woff2 font files");

  for (const metadata of ["pnpm-lock.yaml", "pnpm-workspace.yaml", ".pnpm-workspace-state-v1.json", ".npmrc"]) {
    assert.equal(fs.existsSync(path.join(extRoot, metadata)), false, `VSIX must exclude ${metadata}`);
  }

  for (const file of ["README.md", "CHANGELOG.md"]) {
    const filePath = path.join(extRoot, file);
    assert.ok(fs.existsSync(filePath), `VSIX must contain ${file} for extension details tabs`);
    assert.ok(fs.statSync(filePath).size > 0, `VSIX ${file} must not be empty`);
  }
  const licensePath = [path.join(extRoot, "LICENSE"), path.join(extRoot, "LICENSE.txt")].find((p) => fs.existsSync(p));
  assert.ok(licensePath, "VSIX must contain LICENSE or LICENSE.txt for extension details tabs");
  assert.ok(fs.statSync(licensePath).size > 0, "VSIX license file must not be empty");

  const stagedPkg = JSON.parse(fs.readFileSync(path.join(extRoot, "package.json"), "utf8"));
  assert.deepEqual(stagedPkg.sponsor, pkg.sponsor, "VSIX must preserve sponsor metadata");

  let nodeModulesCount = 0;
  const nmRoot = path.join(extRoot, "node_modules");
  assert.ok(fs.existsSync(nmRoot), "VSIX must contain node_modules/");

  function countFiles(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        countFiles(entryPath);
      } else {
        nodeModulesCount += 1;
      }
    }
  }
  countFiles(nmRoot);
  assert.ok(nodeModulesCount > 10, `expected >10 files in node_modules (marked+dompurify), got ${nodeModulesCount}`);

  const stat = fs.statSync(vsixPath);
  assert.ok(stat.size > 1_000_000, `expected VSIX >1MB, got ${stat.size}`);
} finally {
  await rm(tempRoot, { recursive: true, force: true });
  fs.rmSync(vsixPath, { force: true });
}

console.log("pack-vsix.test.mjs: all assertions passed");
