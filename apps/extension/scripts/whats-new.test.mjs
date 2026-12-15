#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import Module from "node:module";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const extRoot = path.resolve(import.meta.dirname, "..");

const { compareVersions, parseChangelogReleases, selectUpgradeReleases, changelogBodyToPlainText } = require(
  path.join(extRoot, "out", "upgrade", "releaseNotes.js")
);

const sample = `# Changelog

## 简体中文

### [Unreleased]

#### 新增

- 未发布内容

### [2.2.0]

#### 新增

- 第二个版本

### [2.1.0]

#### 修复

- 第一个版本

## English

### [2.2.0]

#### Added

- second release

### [2.1.0]

#### Fixed

- first release
`;

const zh = parseChangelogReleases(sample, "zh");
assert.deepEqual(
  zh.map((release) => release.version),
  ["2.2.0", "2.1.0"]
);
assert.match(zh[0].body, /第二个版本/);
const en = parseChangelogReleases(sample, "en");
assert.deepEqual(
  en.map((release) => release.version),
  ["2.2.0", "2.1.0"]
);
assert.match(en[1].body, /first release/);

assert.equal(compareVersions("2.2.0", "2.1.9"), 1);
assert.equal(compareVersions("v2.2.0", "2.2.0"), 0);
assert.equal(compareVersions("2.2.0", "2.2.0-beta"), 1);

assert.deepEqual(
  selectUpgradeReleases(sample, "2.2.0", undefined, "zh-cn").map((release) => release.version),
  ["2.2.0"]
);
assert.deepEqual(
  selectUpgradeReleases(sample, "2.2.0", "2.1.0", "en").map((release) => release.version),
  ["2.2.0"]
);
assert.deepEqual(selectUpgradeReleases(sample, "2.2.0", "2.2.0", "en"), []);
assert.deepEqual(selectUpgradeReleases(sample, "2.2.0", "2.0.0", "ja").map((release) => release.version), [
  "2.2.0",
  "2.1.0"
]);
assert.deepEqual(selectUpgradeReleases(sample, "2.3.0", "2.1.0", "en"), []);

assert.equal(
  changelogBodyToPlainText("#### 新增\n- **粗体**：`code`\n- [link](https://example.com)"),
  "新增\n• 粗体：code\n• link (https://example.com)"
);

const pkg = require(path.join(extRoot, "package.json"));
const state = new Map();
const vscodeStub = {
  __esModule: true,
  env: { language: "zh-cn" },
  workspace: {
    getConfiguration: () => ({
      get: (_key, fallback) => fallback,
      inspect: () => undefined
    })
  }
};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") {
    return vscodeStub;
  }
  return originalLoad.call(this, request, parent, isMain);
};
vscodeStub.default = vscodeStub;
try {
  const { loadCurrentWhatsNewNotice, loadUpdateNotice, markWhatsNewShown } = require(
    path.join(extRoot, "out", "upgrade", "whatsNew.js")
  );
  const context = {
    extension: { packageJSON: { version: pkg.version } },
    globalState: {
      get: (key, fallback) => (state.has(key) ? state.get(key) : fallback),
      update: async (key, value) => {
        state.set(key, value);
      }
    }
  };

  const allReleases = parseChangelogReleases(
    fs.readFileSync(path.join(extRoot, "CHANGELOG.md"), "utf8"),
    "zh"
  );
  assert.ok(allReleases.length > 1, "fixture changelog covers multiple releases");

  const pending = await loadUpdateNotice(context);
  assert.ok(pending, "first activation prepares current version notice");
  assert.equal(state.has("agentResume.lastSeenVersion"), false, "notice stays pending until shown");
  assert.equal(pending.version, pkg.version);
  assert.equal(pending.notice.version, pkg.version);
  assert.equal(pending.notice.releases.length, allReleases.length);
  assert.equal(pending.notice.releases[0].version, pkg.version);
  assert.doesNotMatch(pending.notice.releases[0].body, /^#{1,6}\s/m);
  assert.doesNotMatch(pending.notice.releases[0].body, /\*\*/);
  assert.match(pending.notice.releases[0].markdown, /^#### /m);

  await markWhatsNewShown(context, pending.version);
  assert.equal(state.get("agentResume.lastSeenVersion"), pkg.version);
  assert.equal(await loadUpdateNotice(context), undefined, "same version does not queue again");

  const current = await loadCurrentWhatsNewNotice(context);
  assert.ok(current, "manual command still loads current release notes");
  assert.equal(current.version, pkg.version);
  assert.equal(current.releases.length, allReleases.length);
  console.log("whats-new.test.mjs: all assertions passed");
} finally {
  Module._load = originalLoad;
}
