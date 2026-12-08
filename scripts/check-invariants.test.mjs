import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkNoVscodeInPackages,
  checkNoDeepWorkspaceImports,
  checkNoShellExec,
  checkNoTrackedSecrets,
  checkNoUnsafeInnerHtml,
  checkNoDevInfoInUserDocs,
  checkPrivatePackages,
  runAllInvariantChecks,
} from "./check-invariants.mjs";

function makeTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arp-invariants-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return dir;
}

test("no-vscode-in-packages flags vscode import in packages/core/src and passes clean files", () => {
  const dirty = makeTempRepo({
    "packages/core/src/bad.ts": `import * as vscode from "vscode";\nexport const x = vscode;\n`,
  });
  const clean = makeTempRepo({
    "packages/core/src/ok.ts": `export const source = "vscode";\n`,
  });
  try {
    assert.equal(checkNoVscodeInPackages(dirty).length, 1);
    assert.equal(checkNoVscodeInPackages(clean).length, 0);
  } finally {
    fs.rmSync(dirty, { recursive: true, force: true });
    fs.rmSync(clean, { recursive: true, force: true });
  }
});

test("no-deep-workspace-imports flags deep core imports and allows public exports", () => {
  const dirty = makeTempRepo({
    "apps/extension/src/bad.ts": `import { x } from "@agent-resume/core/dist/panelHome.js";\n`,
    "apps/extension/src/bad2.ts": `import { y } from "../../../packages/core/src/panelHome.js";\n`,
  });
  const clean = makeTempRepo({
    "apps/extension/src/ok.ts": `import { resolvePanelHome } from "@agent-resume/core/extension";\n`,
  });
  try {
    assert.equal(checkNoDeepWorkspaceImports(dirty).length, 2);
    assert.equal(checkNoDeepWorkspaceImports(clean).length, 0);
  } finally {
    fs.rmSync(dirty, { recursive: true, force: true });
    fs.rmSync(clean, { recursive: true, force: true });
  }
});

test("no-shell-exec flags child_process exec/execSync and allows execFile/RegExp.exec", () => {
  const dirty = makeTempRepo({
    "apps/extension/src/bad.ts": `import { execSync } from "node:child_process";\nexecSync("ls");\n`,
  });
  const clean = makeTempRepo({
    "apps/extension/src/ok.ts": `import { execFileSync } from "node:child_process";\nconst m = /a/.exec("a");\n`,
  });
  try {
    assert.equal(checkNoShellExec(dirty).length, 1);
    assert.equal(checkNoShellExec(clean).length, 0);
  } finally {
    fs.rmSync(dirty, { recursive: true, force: true });
    fs.rmSync(clean, { recursive: true, force: true });
  }
});

test("no-tracked-secrets flags .env and hardcoded tokens, allows .env.example", () => {
  const dir = makeTempRepo({
    ".env": "SECRET=1\n",
    ".env.example": "SECRET=placeholder\n",
    "apps/extension/src/leak.ts": `const k = "ghp_1234567890abcdefghij123456";\n`,
    "apps/extension/src/llmLeak.ts": `const env = "AGENT_RESUME_LLM_API_KEY=secret_value_123456";\n`,
  });
  try {
    const violations = checkNoTrackedSecrets(dir, {
      trackedFiles: [".env", ".env.example", "apps/extension/src/leak.ts", "apps/extension/src/llmLeak.ts"],
    });
    assert.equal(violations.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("no-unsafe-innerhtml flags dynamic innerHTML and allows empty/static resets", () => {
  const dirty = makeTempRepo({
    "apps/extension/media/bad.js": `el.innerHTML = \`<div>\${userTitle}</div>\`;\n`,
  });
  const clean = makeTempRepo({
    "apps/extension/media/ok.js": `el.innerHTML = "";\ncard.innerHTML = '<div class="a"></div>';\n`,
  });
  try {
    assert.equal(checkNoUnsafeInnerHtml(dirty).length, 1);
    assert.equal(checkNoUnsafeInnerHtml(clean).length, 0);
    assert.equal(runAllInvariantChecks(clean, { trackedFiles: ["apps/extension/media/ok.js"] }).length, 0);
  } finally {
    fs.rmSync(dirty, { recursive: true, force: true });
    fs.rmSync(clean, { recursive: true, force: true });
  }
});

test("no-dev-info-in-user-docs flags internal paths/commands and allows CHANGELOG link", () => {
  const dirty = makeTempRepo({
    "docs/panel/guide.md": "Run `pnpm run compile` in `packages/core` and inspect `apps/extension/src/foo.ts`.\n",
  });
  const clean = makeTempRepo({
    "docs/panel/README.md": "See [Changelog](../../apps/extension/CHANGELOG.md) for release notes.\n",
  });
  try {
    assert.equal(checkNoDevInfoInUserDocs(dirty).length, 3);
    assert.equal(checkNoDevInfoInUserDocs(clean).length, 0);
  } finally {
    fs.rmSync(dirty, { recursive: true, force: true });
    fs.rmSync(clean, { recursive: true, force: true });
  }
});

test("require-private-packages flags missing or false private flag", () => {
  const dirty = makeTempRepo({
    "package.json": JSON.stringify({ name: "root", private: false }),
    "apps/extension/package.json": JSON.stringify({ name: "ext" }),
  });
  const clean = makeTempRepo({
    "package.json": JSON.stringify({ name: "root", private: true }),
    "apps/extension/package.json": JSON.stringify({ name: "ext", private: true }),
  });
  try {
    assert.equal(checkPrivatePackages(dirty).length, 2);
    assert.equal(checkPrivatePackages(clean).length, 0);
  } finally {
    fs.rmSync(dirty, { recursive: true, force: true });
    fs.rmSync(clean, { recursive: true, force: true });
  }
});
