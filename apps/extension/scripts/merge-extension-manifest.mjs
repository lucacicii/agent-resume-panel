#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.join(scriptDir, "..");
const manifestDir = path.join(extensionRoot, "manifest");

const variant = process.argv.includes("--variant=marketplace") ? "marketplace" : "openvsx";
const baseFile = variant === "marketplace" ? "base.marketplace.json" : "base.openvsx.json";
const outPath = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : path.join(extensionRoot, "package.json");

const base = JSON.parse(fs.readFileSync(path.join(manifestDir, baseFile), "utf8"));

fs.writeFileSync(outPath, `${JSON.stringify(base, null, 2)}\n`);
console.log(`Merged ${variant} manifest → ${outPath}`);
