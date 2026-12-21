import assert from "node:assert/strict";
import Module from "node:module";
import test from "node:test";

const require = Module.createRequire(import.meta.url);
const originalLoad = Module._load;

class FakeConfig {
  constructor(values = {}) {
    this.values = { ...values };
    this.updates = [];
  }
  get(key, fallback) {
    return key in this.values ? this.values[key] : fallback;
  }
  inspect(key) {
    return {
      key,
      globalValue: this.values[key],
      workspaceValue: undefined,
      workspaceFolderValue: undefined,
      globalLanguageValue: undefined
    };
  }
  async update(key, value) {
    this.updates.push([key, value]);
    if (value === undefined) {
      delete this.values[key];
    } else {
      this.values[key] = value;
    }
  }
}

const vscodeStub = {
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  env: { language: "en" },
  workspace: {
    getConfiguration: () => new FakeConfig()
  }
};
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return vscodeStub;
  return originalLoad.call(this, request, parent, isMain);
};

const sessionMenu = require("../out/menu/sessionContextMenu.js");
const projectMenu = require("../out/menu/projectContextMenu.js");

test("session menu migrates legacy mainActions/itemOrder into actions", async () => {
  const config = new FakeConfig({
    "sessionMenu.mainActions": ["renameSession", "copyResumeCommand", "renameSession", "bogus"],
    "sessionMenu.itemOrder": ["archiveSession", "previewSession", "copyResumeCommand", "renameSession"]
  });
  const migrated = sessionMenu.loadSessionMenuSettings(config);
  assert.deepEqual(migrated.mainActions, ["renameSession", "copyResumeCommand"]);
  assert.deepEqual(migrated.order.slice(0, 4), [
    "renameSession",
    "copyResumeCommand",
    "archiveSession",
    "previewSession"
  ]);

  await sessionMenu.saveSessionMenuSettings(config, migrated);
  assert.equal(config.values["sessionMenu.mainActions"], undefined);
  assert.equal(config.values["sessionMenu.itemOrder"], undefined);
  assert.deepEqual(config.values["sessionMenu.actions"].mainActions, migrated.mainActions);
});

test("project menu migrates legacy mainActions/itemOrder into actions", async () => {
  const config = new FakeConfig({
    "projectMenu.mainActions": ["newClaudeSession", "openFolder"],
    "projectMenu.itemOrder": ["archiveProject", "openTerminal", "openFolder", "newClaudeSession"]
  });
  const migrated = projectMenu.loadProjectMenuSettings(config);
  assert.deepEqual(migrated.mainActions.slice(0, 2), ["newClaudeSession", "openFolder"]);
  assert.deepEqual(migrated.order.slice(0, 4), [
    "newClaudeSession",
    "openFolder",
    "archiveProject",
    "openTerminal"
  ]);

  await projectMenu.saveProjectMenuSettings(config, migrated);
  assert.equal(config.values["projectMenu.mainActions"], undefined);
  assert.equal(config.values["projectMenu.itemOrder"], undefined);
  assert.deepEqual(config.values["projectMenu.actions"].mainActions, migrated.mainActions);
});

test("itemOrder-only config keeps default main actions", () => {
  const projectConfig = new FakeConfig({
    "projectMenu.itemOrder": ["archiveProject", "openFolder", "openTerminal"]
  });
  const loadedProject = projectMenu.loadProjectMenuSettings(projectConfig);
  assert.deepEqual(loadedProject.mainActions, ["openFolder", "openTerminal", "newCodexSession", "newClaudeSession"]);
  assert.deepEqual(loadedProject.order.slice(0, 4), ["openFolder", "openTerminal", "newCodexSession", "newClaudeSession"]);
  assert.ok(loadedProject.order.includes("archiveProject"));

  const sessionConfig = new FakeConfig({
    "sessionMenu.itemOrder": ["archiveSession", "previewSession", "copyResumeCommand", "renameSession"]
  });
  const loadedSession = sessionMenu.loadSessionMenuSettings(sessionConfig);
  assert.deepEqual(loadedSession.mainActions, ["copyResumeCommand", "openProject", "previewSession", "renameSession"]);
  assert.deepEqual(loadedSession.order.slice(0, 4), [
    "copyResumeCommand",
    "openProject",
    "previewSession",
    "renameSession"
  ]);
  assert.ok(loadedSession.order.includes("archiveSession"));
});

test("structured menu settings preserve custom order when non-main items precede main items", async () => {
  const projectConfig = new FakeConfig();
  await projectMenu.saveProjectMenuSettings(projectConfig, {
    order: ["archiveProject", "openFolder", "openTerminal"],
    mainActions: ["openTerminal", "openFolder"]
  });
  const loadedProject = projectMenu.loadProjectMenuSettings(projectConfig);
  assert.deepEqual(loadedProject.order.slice(0, 3), ["archiveProject", "openFolder", "openTerminal"]);
  assert.deepEqual(loadedProject.mainActions, ["openTerminal", "openFolder"]);

  const sessionConfig = new FakeConfig();
  await sessionMenu.saveSessionMenuSettings(sessionConfig, {
    order: ["archiveSession", "renameSession", "previewSession"],
    mainActions: ["previewSession", "renameSession"]
  });
  const loadedSession = sessionMenu.loadSessionMenuSettings(sessionConfig);
  assert.deepEqual(loadedSession.order.slice(0, 3), ["archiveSession", "renameSession", "previewSession"]);
  assert.deepEqual(loadedSession.mainActions, ["previewSession", "renameSession"]);
});
