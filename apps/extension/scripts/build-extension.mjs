#!/usr/bin/env node
/**
 * esbuild bundler for the extension main entry (src/extension.ts -> out/extension.js).
 *
 * Layout contract (see src/util/extensionRoot.ts):
 * - The bundle MUST land at exactly `out/extension.js` (same depth tsc uses) so the
 *   runtime extension-root walk finds package.json in both layouts.
 * - `vscode` stays external; `node:*` builtins are external via --platform=node
 *   (node:sqlite stays a lazy require inside the bundle).
 * - @agent-resume/core + @agent-resume/acp-host (+ zod, @agentclientprotocol/sdk)
 *   are INLINED — the separately-spawned bundles out/mcp-server.cjs and
 *   out/arp-acp.cjs are untouched, and marked/dompurify are never bundled
 *   (webviews load them from loose node_modules files at runtime).
 *
 * Usage:
 *   node scripts/build-extension.mjs [--out <path>] [--minify] [--sourcemap] [--bench] [--runs N]
 *
 *   --out       output file (default: <ext>/out/extension.js). Use e.g.
 *               --out /tmp/extension.bundle.cjs to test-bundle without touching out/.
 *   --bench     after building, compare cold require() time + file count vs the
 *               unbundled out/ tree (uses a vscode stub so it runs outside the editor).
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXTENSION_BUNDLE_MARKER } from "./bundle-marker.mjs";
import { patchResttyBundle } from "./patch-restty.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(scriptDir, "..");

// --- flags -----------------------------------------------------------------
const argv = process.argv.slice(2);
function flagValue(name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}
const hasFlag = (name) => argv.includes(name);
const outfile = path.resolve(flagValue("--out") ?? path.join(extRoot, "out", "extension.js"));
const minify = hasFlag("--minify");
const sourcemap = hasFlag("--sourcemap");
const bench = hasFlag("--bench");
const runs = Number(flagValue("--runs") ?? 7);

// --- load esbuild ----------------------------------------------------------
// esbuild is declared in apps/extension/package.json devDependencies (^0.28.2);
// keep the workspace fallback only for standalone runs before install.
async function loadEsbuild() {
  const mod = await import("esbuild").catch(() => undefined);
  if (mod) {
    return mod.build ? mod : mod.default;
  }
  const repoRoot = path.resolve(extRoot, "..", "..");
  for (const pkg of ["packages/mcp", "packages/acp-host"]) {
    try {
      return createRequire(path.join(repoRoot, pkg, "package.json"))("esbuild");
    } catch {
      // try next
    }
  }
  throw new Error(
    "esbuild not resolvable — add esbuild to apps/extension devDependencies (same ^0.28.2 as packages/mcp)"
  );
}

const esbuild = await loadEsbuild();

// --- build -----------------------------------------------------------------
const warnings = [];
const result = await esbuild.build({
  entryPoints: [path.join(extRoot, "src", "extension.ts")],
  outfile,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  external: ["vscode"],
  banner: { js: EXTENSION_BUNDLE_MARKER },
  minify,
  sourcemap,
  logLevel: "silent",
  legalComments: "none"
});
for (const w of result.warnings) {
  warnings.push(`${w.location ? `${w.location.file}:${w.location.line}` : ""} ${w.text}`);
}

const bundleBytes = fs.statSync(outfile).size;
console.log(`bundle: ${outfile} (${(bundleBytes / 1024).toFixed(1)} KB, minify=${minify})`);
if (warnings.length) {
  console.log(`esbuild warnings (${warnings.length}):`);
  for (const w of warnings.slice(0, 10)) console.log(`  - ${w}`);
}
if (path.resolve(outfile) === path.join(extRoot, "out", "extension.js")) {
  if (!sourcemap) {
    fs.rmSync(`${outfile}.map`, { force: true });
  }
  const vendorDir = path.join(extRoot, "vendor");
  fs.mkdirSync(vendorDir, { recursive: true });
  const vendorBundles = [
    ["mermaid/dist/mermaid.min.js", "mermaid.min.js"],
    ["chart.js/dist/chart.umd.min.js", "chart.umd.min.js"],
    ["@panzoom/panzoom/dist/panzoom.min.js", "panzoom.min.js"],
    ["katex/dist/katex.min.js", "katex.min.js"],
    ["katex/dist/katex.min.css", "katex.min.css"],
    ["restty/dist/restty.esm.js", "restty.esm.js"]
  ];
  for (const [relSrc, destName] of vendorBundles) {
    const src = path.join(extRoot, "node_modules", ...relSrc.split("/"));
    if (!fs.existsSync(src)) {
      throw new Error(`Missing webview vendor bundle: ${src}. Run pnpm install first.`);
    }
    const dest = path.join(vendorDir, destName);
    if (destName === "restty.esm.js") {
      fs.writeFileSync(dest, patchResttyBundle(fs.readFileSync(src, "utf8")), "utf8");
    } else {
      fs.copyFileSync(src, dest);
    }
  }
  const katexFontsSrc = path.join(extRoot, "node_modules", "katex", "dist", "fonts");
  const katexFontsDest = path.join(vendorDir, "fonts");
  if (!fs.existsSync(katexFontsSrc)) {
    throw new Error(`Missing KaTeX fonts directory: ${katexFontsSrc}. Run pnpm install first.`);
  }
  fs.mkdirSync(katexFontsDest, { recursive: true });
  const woff2Fonts = fs.readdirSync(katexFontsSrc).filter((f) => f.endsWith(".woff2"));
  if (woff2Fonts.length === 0) {
    throw new Error(`No .woff2 font files found in ${katexFontsSrc}.`);
  }
  for (const fontFile of woff2Fonts) {
    fs.copyFileSync(path.join(katexFontsSrc, fontFile), path.join(katexFontsDest, fontFile));
  }
  await esbuild.build({
    stdin: {
      contents: 'import hljs from "highlight.js/lib/common"; globalThis.hljs = hljs;',
      resolveDir: extRoot,
      loader: "js"
    },
    outfile: path.join(vendorDir, "highlight.min.js"),
    bundle: true,
    minify: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    logLevel: "silent",
    legalComments: "none"
  });
  console.log("note: out/mcp-server.cjs and out/arp-acp.cjs are separate bundles and are untouched");
}

// --- bench -----------------------------------------------------------------
if (!bench) {
  process.exit(0);
}

const benchDir = fs.mkdtempSync(path.join(os.tmpdir(), "ext-bundle-bench-"));
try {
fs.writeFileSync(
  path.join(benchDir, "vscode-stub.cjs"),
  // Deep proxy: any property access / call / construction returns another stub.
  // `then` must be undefined so awaited stubs are not treated as thenables.
  [
    "function make() {",
    "  const h = {",
    "    get(t, p) {",
    '      if (p === "then") return undefined;',
    '      if (p === Symbol.toPrimitive) return () => "";',
    "      if (!(p in t)) t[p] = new Proxy(function stub() {}, h);",
    "      return t[p];",
    "    },",
    "    apply() { return new Proxy(function stub() {}, h); },",
    "    construct() { return new Proxy(function stub() {}, h); }",
    "  };",
    "  return new Proxy(function stub() {}, h);",
    "}",
    "module.exports = make();",
    ""
  ].join("\n"),
  "utf8"
);
fs.writeFileSync(
  path.join(benchDir, "require-bench.cjs"),
  [
    "const Module = require('node:module');",
    "const path = require('node:path');",
    "const stub = process.argv[2];",
    "const target = process.argv[3];",
    "const orig = Module._resolveFilename;",
    "Module._resolveFilename = function (request, ...rest) {",
    "  if (request === 'vscode') return stub;",
    "  return orig.call(this, request, ...rest);",
    "};",
    "const t0 = process.hrtime.bigint();",
    "require(target);",
    "const ms = Number(process.hrtime.bigint() - t0) / 1e6;",
    "console.log(JSON.stringify({ ms }));",
    ""
  ].join("\n"),
  "utf8"
);

function walkJs(dir) {
  const out = { files: 0, bytes: 0 };
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const sub = walkJs(p);
      out.files += sub.files;
      out.bytes += sub.bytes;
    } else if (e.name.endsWith(".js")) {
      out.files += 1;
      out.bytes += fs.statSync(p).size;
    }
  }
  return out;
}

function coldRequireMs(target) {
  const times = [];
  for (let i = 0; i < runs; i += 1) {
    const r = spawnSync(
      process.execPath,
      [path.join(benchDir, "require-bench.cjs"), path.join(benchDir, "vscode-stub.cjs"), target],
      { cwd: extRoot, encoding: "utf8" }
    );
    if (r.status !== 0) {
      console.error(`cold require failed for ${target}:\n${r.stderr}`);
      process.exit(1);
    }
    times.push(JSON.parse(r.stdout).ms);
  }
  times.sort((a, b) => a - b);
  return { median: times[Math.floor(times.length / 2)], min: times[0], max: times[times.length - 1] };
}

const unbundled = walkJs(path.join(extRoot, "out"));
const unbundledEntry = path.join(extRoot, "out", "extension.js");
const hasUnbundled =
  fs.existsSync(unbundledEntry) &&
  path.resolve(outfile) !== path.resolve(unbundledEntry) &&
  /require\("\.\//.test(fs.readFileSync(unbundledEntry, "utf8"));

console.log("\nbundle vs unbundled out/ tree:");
console.log(`  bundle:  1 file, ${(bundleBytes / 1024).toFixed(1)} KB`);
console.log(
  `  out/:    ${unbundled.files} files, ${(unbundled.bytes / 1024).toFixed(1)} KB (incl. mcp-server.cjs/arp-acp.cjs siblings)`
);

const bundledTimes = coldRequireMs(outfile);
console.log(
  `  cold require bundle:   median ${bundledTimes.median.toFixed(2)} ms  (min ${bundledTimes.min.toFixed(2)}, max ${bundledTimes.max.toFixed(2)}, n=${runs})`
);
if (hasUnbundled) {
  const unbundledTimes = coldRequireMs(unbundledEntry);
  console.log(
    `  cold require out/:     median ${unbundledTimes.median.toFixed(2)} ms  (min ${unbundledTimes.min.toFixed(2)}, max ${unbundledTimes.max.toFixed(2)}, n=${runs})`
  );
  console.log(
    `  -> ${((1 - bundledTimes.median / unbundledTimes.median) * 100).toFixed(0)}% faster median cold require (single-file parse vs ${unbundled.files}-file graph)`
  );
} else {
  console.log("  (no raw tsc out/extension.js distinct from --out — skipped unbundled comparison)");
}
} finally {
  fs.rmSync(benchDir, { recursive: true, force: true });
}
