#!/usr/bin/env node

import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const extensionRoot = join(import.meta.dirname, "..");
const repoRoot = join(extensionRoot, "..", "..");
const bundles = [
  {
    label: "MCP bundle",
    src: join(repoRoot, "packages", "mcp", "dist", "agent-resume-mcp.cjs"),
    dest: join(extensionRoot, "out", "mcp-server.cjs")
  },
  {
    label: "recall hook bundle",
    src: join(repoRoot, "packages", "mcp", "dist", "agent-resume-hook.cjs"),
    dest: join(extensionRoot, "out", "hook.cjs")
  }
];

for (const { label, src, dest } of bundles) {
  if (!existsSync(src)) {
    throw new Error(`Missing ${label}: ${src}. Run pnpm run build:mcp first.`);
  }
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  chmodSync(dest, 0o755);
  console.log(`Copied ${label} → ${dest}`);
}
