#!/usr/bin/env node

// Extracts one version's release notes out of the extension changelog so the
// GitHub Release body and Marketplace/Open VSX notes share one source.

import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const changelog = fs.readFileSync(path.join(root, "apps/extension/CHANGELOG.md"), "utf8");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "apps/extension/package.json"), "utf8"));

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

const lang = options.lang ?? "en";
const outPath = options.out;
const compareFrom = options["compare-from"];
const version = (positionals[0] ?? pkg.version).replace(/^v/, "");

const LANG_HEADINGS = { en: "English", zh: "简体中文" };
const heading = LANG_HEADINGS[lang];
if (!heading) {
  throw new Error(`Unknown --lang=${lang}. Expected en or zh.`);
}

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
  new RegExp(`\\n### \\[${version.replace(/\./g, "\\.")}\\]\\n([\\s\\S]*?)(?=\\n### \\[|$)`)
);
if (!match) {
  console.error(`CHANGELOG.md "${heading}" has no entry for ${version} (package.json is ${pkg.version}).`);
  process.exit(1);
}

// Keep `####` groups as bold lines so the notes read the same on GitHub,
// the Marketplace, and a terminal.
const body = match[1]
  .trim()
  .split("\n")
  .map((line) => line.replace(/^#### (.+)$/, "**$1**"))
  .join("\n");

const repository = pkg.repository?.url ?? pkg.repository ?? "";
const slug = repository.match(/github\.com[/:](.+?)(?:\.git)?$/)?.[1];
const notes = compareFrom && slug
  ? `${body}\n\n**Full Changelog**: https://github.com/${slug}/compare/${compareFrom}...v${version}`
  : body;

if (outPath) {
  const target = path.isAbsolute(outPath) ? outPath : path.join(root, outPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${notes}\n`);
  console.error(`Wrote ${outPath} (v${version}, ${lang}).`);
} else {
  process.stdout.write(`${notes}\n`);
}
