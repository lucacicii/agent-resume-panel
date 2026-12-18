#!/usr/bin/env node

// Extracts one version's release notes out of the extension changelog so the
// GitHub Release body and Marketplace/Open VSX notes share one source.

import fs from "node:fs";
import path from "node:path";
import {
  extractReleaseNotes,
  readChangelog,
  readManifest,
  repoRoot,
  repositorySlug
} from "./lib/release-notes.mjs";

const FLAGS = new Set(["--lang", "--out", "--compare-from"]);
const options = {};
const positionals = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (FLAGS.has(arg)) {
    options[arg.slice(2)] = argv[++i];
  } else if (arg.startsWith("--")) {
    throw new Error(`Unknown flag: ${arg}`);
  } else {
    positionals.push(arg);
  }
}

const pkg = readManifest();
const lang = options.lang ?? "en";
const outPath = options.out;
const compareFrom = options["compare-from"];
const version = (positionals[0] ?? pkg.version).replace(/^v/, "");

try {
  const notes = extractReleaseNotes({
    changelog: readChangelog(),
    version,
    lang,
    compareFrom,
    slug: repositorySlug(pkg)
  });

  if (outPath) {
    const target = path.isAbsolute(outPath) ? outPath : path.join(repoRoot, outPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${notes}\n`);
    console.error(`Wrote ${outPath} (v${version}, ${lang}).`);
  } else {
    process.stdout.write(`${notes}\n`);
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
