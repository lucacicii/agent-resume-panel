#!/usr/bin/env node

import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const extensionRoot = join(import.meta.dirname, "..");
const repoRoot = join(extensionRoot, "..", "..");
const src = join(repoRoot, "packages", "acp-host", "dist", "arp-acp.cjs");
const dest = join(extensionRoot, "out", "arp-acp.cjs");

if (!existsSync(src)) {
  throw new Error(`Missing ACP host bundle: ${src}. Run pnpm run build:acp-host first.`);
}

mkdirSync(dirname(dest), { recursive: true });
copyFileSync(src, dest);
chmodSync(dest, 0o755);
console.log(`Copied ACP host bundle → ${dest}`);
