import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Module from "node:module";
import test from "node:test";

const require = Module.createRequire(import.meta.url);
const outModule = new URL("../out/settings/panelSettingsFile.js", import.meta.url).pathname;
const originalLoad = Module._load;
let explicitSettings = {};
const vscodeMock = {
  workspace: {
    getConfiguration: () => ({
      get(key, fallback) {
        return key in explicitSettings ? explicitSettings[key] : fallback;
      },
      inspect(key) {
        return key in explicitSettings ? { globalValue: explicitSettings[key] } : undefined;
      }
    })
  }
};
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return vscodeMock;
  return originalLoad.call(this, request, parent, isMain);
};
const { syncPanelPluginSettings } = require(outModule);

test("panel settings bridge omits absent plugin defaults", async () => {
  const panelHome = mkdtempSync(join(tmpdir(), "arp-panel-bridge-"));
  try {
    explicitSettings = { panelHome };
    await syncPanelPluginSettings();
    const written = JSON.parse(readFileSync(join(panelHome, "settings.json"), "utf8"));
    assert.equal(written.showArchivedCodex, undefined);
    assert.equal(written.showArchivedOpenCode, undefined);
    assert.equal(written.showSubagentClaude, undefined);
    assert.equal(written.codexHome, undefined);
  } finally {
    rmSync(panelHome, { recursive: true, force: true });
  }
});

test("panel settings bridge keeps explicit, existing, and override values", async () => {
  const panelHome = mkdtempSync(join(tmpdir(), "arp-panel-bridge-"));
  try {
    mkdirSync(panelHome, { recursive: true });
    writeFileSync(join(panelHome, "settings.json"), JSON.stringify({ showSubagentAlma: false }));
    explicitSettings = { panelHome, showArchivedCodex: true };
    await syncPanelPluginSettings({ showArchivedOpenCode: true });
    const written = JSON.parse(readFileSync(join(panelHome, "settings.json"), "utf8"));
    assert.equal(written.showArchivedCodex, true);
    assert.equal(written.showArchivedOpenCode, true);
    assert.equal(written.showSubagentAlma, false);
    assert.equal(written.showSubagentPi, undefined);
  } finally {
    rmSync(panelHome, { recursive: true, force: true });
  }
});
