#!/usr/bin/env node
/**
 * Repository architectural & security invariant checker.
 * Replaces prose rules from AGENTS.md / .agents/ with executable checks.
 *
 * Usage:
 *   node scripts/check-invariants.mjs [--root <dir>]
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CODE_EXT_RE = /\.(ts|tsx|js|mjs|cjs)$/;
const IGNORED_DIRS = new Set(["node_modules", "dist", "out", ".git", ".herdr", "coverage"]);

// Existing audited DOMPurify / sanitized-HTML / static-SVG innerHTML sites.
// Any new dynamic innerHTML assignment outside this allowlist fails the check.
const INNER_HTML_ALLOWLIST = new Set([
  "apps/extension/media/acpChat.js:summary.innerHTML =",
  "apps/extension/media/acpChat.js:textEl.innerHTML = html;",
  "apps/extension/media/acpChat.js:mdBody.innerHTML = streamView.mdHtml;",
  "apps/extension/media/chatPanel.js:node.innerHTML = `<div class=\"role\">${roleLabel(message)}</div><div class=\"text\"></div>`;",
  "apps/extension/media/previewMarkdown.js:el.innerHTML = html;",
  "apps/extension/media/sessionPreview.js:text.innerHTML = cached.html;",
  "apps/extension/media/sidebarPanel.js:svg.innerHTML = paths[name] || paths.more;",
  "apps/extension/media/sidebarPanel.js:body.innerHTML = html;",
]);

const SECRET_PATTERNS = [
  { name: "github-pat", re: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { name: "github-fine-pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: "openai-key", re: /\bsk-[A-Za-z0-9]{24,}\b/ },
  { name: "ovsx-pat-literal", re: /\bOVSX_PAT\s*=\s*["']?[A-Za-z0-9_\-]{12,}/ },
  { name: "vsce-pat-literal", re: /\bVSCE_PAT\s*=\s*["']?[A-Za-z0-9_\-]{12,}/ },
  { name: "agent-resume-llm-key-literal", re: /\bAGENT_RESUME_LLM_API_KEY\s*=\s*["']?[A-Za-z0-9_\-]{12,}/ },
];

function walkFiles(dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, results);
    } else if (entry.isFile() && predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

function toRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join("/");
}

/**
 * Rule 1: packages/* must never import or require "vscode".
 */
export function checkNoVscodeInPackages(rootDir) {
  const violations = [];
  const packagesDir = path.join(rootDir, "packages");
  if (!fs.existsSync(packagesDir)) return violations;

  for (const pkg of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!pkg.isDirectory()) continue;
    const srcDir = path.join(packagesDir, pkg.name, "src");
    for (const file of walkFiles(srcDir, (f) => CODE_EXT_RE.test(f))) {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (
          /\bfrom\s+["']vscode["']/.test(line) ||
          /\brequire\s*\(\s*["']vscode["']\s*\)/.test(line) ||
          /\bimport\s*\(\s*["']vscode["']\s*\)/.test(line)
        ) {
          violations.push({
            rule: "no-vscode-in-packages",
            file: toRel(rootDir, file),
            line: idx + 1,
            message: `Forbidden "vscode" import in workspace package: ${line.trim()}`,
          });
        }
      });
    }
  }
  return violations;
}

/**
 * Rule 2: No deep imports bypassing @agent-resume/* package exports
 * or relative imports escaping across workspace src/ boundaries.
 */
export function checkNoDeepWorkspaceImports(rootDir) {
  const violations = [];
  const scanRoots = [
    path.join(rootDir, "apps", "extension", "src"),
    ...fs.existsSync(path.join(rootDir, "packages"))
      ? fs
          .readdirSync(path.join(rootDir, "packages"), { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => path.join(rootDir, "packages", d.name, "src"))
      : [],
  ];

  const deepPkgRe = /["']@agent-resume\/(core|mcp|acp-host)\/(src|dist)\//;
  const crossRelRe = /["'](?:\.\.\/)+(?:packages|apps)\/[^"']+\/src\//;

  for (const dir of scanRoots) {
    for (const file of walkFiles(dir, (f) => CODE_EXT_RE.test(f))) {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (deepPkgRe.test(line) || crossRelRe.test(line)) {
          violations.push({
            rule: "no-deep-workspace-imports",
            file: toRel(rootDir, file),
            line: idx + 1,
            message: `Deep workspace import bypasses package exports: ${line.trim()}`,
          });
        }
      });
    }
  }
  return violations;
}

/**
 * Rule 3: No child_process exec() / execSync() shell execution in src/.
 * Use execFile / execFileSync / spawn / spawnSync with argument arrays instead.
 */
export function checkNoShellExec(rootDir) {
  const violations = [];
  const scanRoots = [
    path.join(rootDir, "apps", "extension", "src"),
    ...fs.existsSync(path.join(rootDir, "packages"))
      ? fs
          .readdirSync(path.join(rootDir, "packages"), { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => path.join(rootDir, "packages", d.name, "src"))
      : [],
  ];

  const importExecRe =
    /\bimport\s*\{[^}]*\bexec(Sync)?\b[^}]*\}\s*from\s*["'](?:node:)?child_process["']/;
  const requireExecRe =
    /\b(?:const|let|var)\s*\{[^}]*\bexec(Sync)?\b[^}]*\}\s*=\s*require\s*\(\s*["'](?:node:)?child_process["']\s*\)/;
  const memberExecRe = /\bchild_?[Pp]rocess\.exec(?:Sync)?\s*\(/;

  for (const dir of scanRoots) {
    for (const file of walkFiles(dir, (f) => CODE_EXT_RE.test(f))) {
      if (/\.test\./.test(file)) continue;
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (importExecRe.test(line) || requireExecRe.test(line) || memberExecRe.test(line)) {
          violations.push({
            rule: "no-shell-exec",
            file: toRel(rootDir, file),
            line: idx + 1,
            message: `Avoid child_process exec/execSync (use execFile/spawn with arg arrays): ${line.trim()}`,
          });
        }
      });
    }
  }
  return violations;
}

/**
 * Rule 4: No tracked .env files or hardcoded secret tokens.
 */
export function checkNoTrackedSecrets(rootDir, { trackedFiles } = {}) {
  const violations = [];
  let files = trackedFiles;
  if (!files) {
    try {
      const out = execFileSync("git", ["ls-files"], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      files = out
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      files = walkFiles(rootDir, () => true).map((f) => toRel(rootDir, f));
    }
  }

  for (const rel of files) {
    const base = path.basename(rel);
    if ((base === ".env" || base.startsWith(".env.")) && base !== ".env.example") {
      violations.push({
        rule: "no-tracked-secrets",
        file: rel,
        line: 1,
        message: `Tracked .env file is forbidden: ${rel}`,
      });
      continue;
    }

    if (!/\.(ts|tsx|js|mjs|cjs|json|yml|yaml|sh)$/.test(rel)) continue;
    if (/\.test\./.test(rel) || rel === "scripts/check-invariants.mjs") continue;

    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) continue;
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > 512 * 1024) continue;

    const lines = fs.readFileSync(abs, "utf8").split("\n");
    lines.forEach((line, idx) => {
      for (const pat of SECRET_PATTERNS) {
        if (pat.re.test(line)) {
          violations.push({
            rule: "no-tracked-secrets",
            file: rel,
            line: idx + 1,
            message: `Possible hardcoded secret (${pat.name}) detected`,
          });
        }
      }
    });
  }
  return violations;
}

/**
 * Rule 5: No new unsanitized innerHTML assignments in extension media/src.
 */
export function checkNoUnsafeInnerHtml(rootDir) {
  const violations = [];
  const scanRoots = [
    path.join(rootDir, "apps", "extension", "media"),
    path.join(rootDir, "apps", "extension", "src"),
  ];

  const assignRe = /\.innerHTML\s*=\s*(.+)$/;
  const emptyLiteralRe = /^(""|''|``)\s*;?\s*$/;
  const staticLiteralRe = /^("[^"\\]*"|'[^'\\]*')\s*;?\s*$/;

  for (const dir of scanRoots) {
    for (const file of walkFiles(dir, (f) => CODE_EXT_RE.test(f))) {
      if (/\.test\./.test(file)) continue;
      const rel = toRel(rootDir, file);
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
        const m = assignRe.exec(trimmed);
        if (!m) return;
        const rhs = m[1].trim();
        if (emptyLiteralRe.test(rhs) || staticLiteralRe.test(rhs)) return;
        if (INNER_HTML_ALLOWLIST.has(`${rel}:${trimmed}`)) return;

        violations.push({
          rule: "no-unsafe-innerhtml",
          file: rel,
          line: idx + 1,
          message: `Unallowlisted dynamic innerHTML assignment (use textContent/DOM APIs or sanitized Markdown path): ${trimmed}`,
        });
      });
    }
  }
  return violations;
}

/**
 * Rule 6: Public user docs under docs/panel/ must not leak internal repo paths or build commands.
 */
export function checkNoDevInfoInUserDocs(rootDir) {
  const violations = [];
  const docsDir = path.join(rootDir, "docs", "panel");
  if (!fs.existsSync(docsDir)) return violations;

  const forbiddenPatterns = [
    { name: "internal-package-path", re: /\bpackages\/(core|mcp|acp-host)\b/ },
    { name: "internal-extension-path", re: /\bapps\/extension\/(src|scripts|manifest|media)\b/ },
    { name: "pnpm-run-command", re: /\bpnpm\s+run\b/ },
    { name: "invariant-script", re: /\bcheck-invariants\.mjs\b/ },
    { name: "tsconfig-ref", re: /\btsconfig\.json\b/ },
  ];

  for (const file of walkFiles(docsDir, (f) => f.endsWith(".md"))) {
    const rel = toRel(rootDir, file);
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.forEach((line, idx) => {
      for (const pat of forbiddenPatterns) {
        if (pat.re.test(line)) {
          violations.push({
            rule: "no-dev-info-in-user-docs",
            file: rel,
            line: idx + 1,
            message: `Internal dev/repo detail (${pat.name}) leaked into user docs: ${line.trim()}`,
          });
        }
      }
    });
  }
  return violations;
}

/**
 * Rule 7: Root and extension package.json must keep "private": true to prevent accidental npm publish.
 */
export function checkPrivatePackages(rootDir) {
  const violations = [];
  const targets = ["package.json", "apps/extension/package.json"];
  for (const rel of targets) {
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(abs, "utf8"));
      if (pkg.private !== true) {
        violations.push({
          rule: "require-private-packages",
          file: rel,
          line: 1,
          message: `${rel} must set "private": true to prevent accidental npm publishing`,
        });
      }
    } catch (err) {
      violations.push({
        rule: "require-private-packages",
        file: rel,
        line: 1,
        message: `Failed to parse ${rel}: ${err.message}`,
      });
    }
  }
  return violations;
}

export function runAllInvariantChecks(rootDir, opts = {}) {
  return [
    ...checkNoVscodeInPackages(rootDir),
    ...checkNoDeepWorkspaceImports(rootDir),
    ...checkNoShellExec(rootDir),
    ...checkNoTrackedSecrets(rootDir, opts),
    ...checkNoUnsafeInnerHtml(rootDir),
    ...checkNoDevInfoInUserDocs(rootDir),
    ...checkPrivatePackages(rootDir),
  ];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rootIdx = process.argv.indexOf("--root");
  const rootDir = rootIdx !== -1 && process.argv[rootIdx + 1]
    ? path.resolve(process.argv[rootIdx + 1])
    : process.cwd();

  const violations = runAllInvariantChecks(rootDir);
  if (violations.length > 0) {
    console.error(`Invariant check failed (${violations.length} violation${violations.length === 1 ? "" : "s"}):`);
    for (const v of violations) {
      console.error(`  [${v.rule}] ${v.file}:${v.line} — ${v.message}`);
    }
    process.exit(1);
  }
  console.log("Invariant checks passed (7 rules: no-vscode-in-packages, no-deep-workspace-imports, no-shell-exec, no-tracked-secrets, no-unsafe-innerhtml, no-dev-info-in-user-docs, require-private-packages).");
}
