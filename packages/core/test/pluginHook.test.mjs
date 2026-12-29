import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  PluginManager,
  ProviderRegistry,
  generateExternalPluginArtifacts,
  providerRegistry,
  registerBuiltinAgentPlugins,
  validateAgentPluginManifest
} from "../dist/index.js";

function writeCodePlugin(panelHome, manifest) {
  const version = manifest.version ?? "1.0.0";
  const dir = path.join(panelHome, "plugins", manifest.id, version);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  fs.writeFileSync(
    path.join(dir, "plugin.cjs"),
    'const manifest = require("./manifest.json");\nconst hooks = {};\nmodule.exports = { manifest, hooks };\n',
    "utf8"
  );
  return dir;
}

test("built-in manifests declare recall hook clients for supported agents", () => {
  const claude = providerRegistry.get("claude");
  assert.ok(claude?.manifest.hook);
  assert.equal(claude.manifest.hook.label, "Claude Code");
  assert.equal(claude.manifest.hook.format, "json-claude-settings");
  assert.equal(claude.manifest.hook.event, "UserPromptSubmit");
  const ids = providerRegistry.hookPlugins().map((plugin) => plugin.manifest.id);
  for (const expected of ["claude", "codex", "agy", "opencode", "grok", "pi", "omp", "alma"]) {
    assert.ok(ids.includes(expected), `expected built-in hook plugin ${expected}`);
  }
  assert.equal(providerRegistry.get("opencode")?.manifest.hook?.format, "opencode-plugin");
  assert.equal(providerRegistry.get("opencode")?.manifest.hook?.event, "chat.message");
  assert.equal(providerRegistry.get("agy")?.manifest.hook?.format, "json-agy-hooks");
  assert.equal(providerRegistry.get("agy")?.manifest.hook?.event, "PreInvocation");
  assert.equal(providerRegistry.get("pi")?.manifest.hook?.format, "pi-extension");
  assert.equal(providerRegistry.get("omp")?.manifest.hook?.format, "pi-extension");
  assert.equal(providerRegistry.get("alma")?.manifest.hook?.format, "json-alma-hooks");
  assert.equal(providerRegistry.get("cursor")?.manifest.hook, undefined);
});

test("hook manifest defaults event and detectPaths and rejects invalid format/path", () => {
  const manifest = validateAgentPluginManifest(
    {
      id: "hook-agent",
      label: "Hook Agent",
      hook: {
        label: "Hook Agent CLI",
        configPath: "{homeDir}/.{id}/settings.json"
      }
    },
    "test"
  );
  assert.deepEqual(manifest.hook, {
    label: "Hook Agent CLI",
    format: "json-claude-settings",
    event: "UserPromptSubmit",
    configPath: "{homeDir}/.{id}/settings.json",
    detectPaths: ["{homeDir}/.{id}/settings.json"]
  });

  for (const format of [
    "json-claude-settings",
    "json-mcode-hooks",
    "json-agy-hooks",
    "json-alma-hooks",
    "pi-extension",
    "opencode-plugin"
  ]) {
    const parsed = validateAgentPluginManifest(
      { id: "fmt-hook", label: "Fmt", hook: { format } },
      "test"
    );
    assert.equal(parsed.hook?.format, format);
  }

  assert.throws(
    () =>
      validateAgentPluginManifest(
        { id: "bad-hook", label: "Bad", hook: { format: "unknown" } },
        "test"
      ),
    /Invalid hook\.format/
  );
  assert.throws(
    () =>
      validateAgentPluginManifest(
        { id: "bad-hook", label: "Bad", hook: { configPath: "{bogus}/settings.json" } },
        "test"
      ),
    /Unknown path placeholder/
  );
});

test("generated plugin preserves a declarative hook spec", () => {
  const { manifest, files } = generateExternalPluginArtifacts({
    id: "acme-code",
    name: "Acme Code",
    label: "Acme Code",
    hook: {
      label: "Acme Code CLI",
      event: "CustomPrompt",
      configPath: "{homeDir}/.acme-code/settings.json",
      order: 2
    }
  });
  assert.deepEqual(manifest.hook, {
    label: "Acme Code CLI",
    format: "json-claude-settings",
    event: "CustomPrompt",
    configPath: "{homeDir}/.acme-code/settings.json",
    detectPaths: ["{homeDir}/.acme-code/settings.json"],
    order: 2
  });
  assert.equal(JSON.parse(files["manifest.json"]).hook.event, "CustomPrompt");
});

test("external plugin hook resolves paths through the declarative compiler", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arp-plugin-hook-"));
  try {
    writeCodePlugin(tmpDir, {
      id: "acme-code",
      label: "Acme Code",
      hook: {
        label: "Acme Code CLI",
        configPath: "{homeDir}/.acme-code/settings.json",
        detectPaths: ["{homeDir}/.acme-code"]
      }
    });
    const registry = new ProviderRegistry();
    registerBuiltinAgentPlugins(registry);
    const manager = new PluginManager({
      panelHome: tmpDir,
      registry,
      host: "extension",
      requestApproval: () => true
    });
    const report = await manager.reload();
    assert.deepEqual(report.loaded, ["acme-code"]);
    const plugin = registry.hookPlugins().find((entry) => entry.manifest.id === "acme-code");
    assert.ok(plugin);
    const resolved = plugin.hooks.hook?.resolvePaths?.({
      homeDir: "/tmp/demo-home",
      platform: "darwin"
    });
    assert.deepEqual(resolved, {
      configPath: "/tmp/demo-home/.acme-code/settings.json",
      detectPaths: ["/tmp/demo-home/.acme-code"]
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
