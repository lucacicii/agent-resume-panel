import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { providerRegistry, validateAgentPluginManifest } from "@agent-resume/core/extension";
import {
  RECALL_HOOK_MARKER,
  buildRecallHookCommand,
  detectHookClients,
  removeHookClientConfig,
  upsertHookClientConfig
} from "../out/hooks/hookConfigWriters.js";

function claudeClient(homeDir) {
  const clients = detectHookClients({ homeDir, platform: "darwin" });
  const client = clients.find((entry) => entry.id === "claude");
  assert.ok(client, "expected claude hook client");
  return client;
}

test("recall hook config writers register, detect, preserve user hooks, and remove", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-cfg-"));
  const claudeDir = path.join(tmpHome, ".claude");
  const settingsPath = path.join(claudeDir, "settings.json");
  try {
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          theme: "dark",
          hooks: {
            UserPromptSubmit: [
              { hooks: [{ type: "command", command: "echo user-hook" }] },
              {
                hooks: [
                  { type: "command", command: "echo shared-hook" },
                  { type: "command", command: "node old-hook.cjs --agent-resume-hook" }
                ]
              }
            ],
            Stop: [{ hooks: [{ type: "command", command: "echo stop-hook" }] }]
          }
        },
        null,
        2
      ),
      "utf8"
    );

    let client = claudeClient(tmpHome);
    assert.equal(client.installed, true);
    assert.equal(client.registered, true, "existing marker entry makes client registered");

    // Clean state starts as registered because of fixture; remove first.
    assert.equal(removeHookClientConfig(client), true);
    client = claudeClient(tmpHome);
    assert.equal(client.registered, false);

    const spec = {
      command: "/Users/me/my node/bin/node",
      args: ["/Users/me/.agent-resume-panel/bin/agent-resume-hook.cjs", "--panel-home", "/Users/me/panel home"]
    };
    upsertHookClientConfig(client, spec);
    upsertHookClientConfig(client, spec);

    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(settings.theme, "dark");
    const promptGroups = settings.hooks.UserPromptSubmit;
    const markerEntries = promptGroups.flatMap((group) =>
      group.hooks.filter((entry) => entry.command.includes(RECALL_HOOK_MARKER))
    );
    assert.equal(markerEntries.length, 1, "upsert must stay idempotent");
    assert.equal(
      markerEntries[0].command,
      buildRecallHookCommand(spec, process.platform)
    );
    assert.deepEqual(settings.hooks.Stop, [
      { hooks: [{ type: "command", command: "echo stop-hook" }] }
    ]);
    assert.deepEqual(promptGroups[0], {
      hooks: [{ type: "command", command: "echo user-hook" }]
    });
    assert.deepEqual(promptGroups[1], {
      hooks: [{ type: "command", command: "echo shared-hook" }]
    });
    assert.equal(claudeClient(tmpHome).registered, true);

    assert.equal(removeHookClientConfig(client), true);
    client = claudeClient(tmpHome);
    assert.equal(client.registered, false);
    const cleaned = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(cleaned.hooks.UserPromptSubmit.length, 2);
    assert.deepEqual(cleaned.hooks.Stop, [
      { hooks: [{ type: "command", command: "echo stop-hook" }] }
    ]);
    assert.equal(removeHookClientConfig(client), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("recall hook removal prunes empty hook containers", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-clean-"));
  const claudeDir = path.join(tmpHome, ".claude");
  const settingsPath = path.join(claudeDir, "settings.json");
  try {
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ model: "sonnet" }), "utf8");
    const client = claudeClient(tmpHome);
    upsertHookClientConfig(client, {
      command: "node",
      args: ["/tmp/agent-resume-hook.cjs"]
    });
    let settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(settings.model, "sonnet");
    assert.ok(settings.hooks.UserPromptSubmit);

    assert.equal(removeHookClientConfig(client), true);
    settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.deepEqual(settings, { model: "sonnet" });
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("recall hook writers reject malformed config without overwriting it", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-bad-"));
  const claudeDir = path.join(tmpHome, ".claude");
  const settingsPath = path.join(claudeDir, "settings.json");
  try {
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(settingsPath, "{ broken json", "utf8");
    const client = claudeClient(tmpHome);
    assert.equal(client.registered, false);
    assert.equal(client.configInvalid, true);
    assert.throws(
      () => upsertHookClientConfig(client, { command: "node", args: ["/tmp/hook.cjs"] }),
      /Invalid JSON/
    );
    assert.equal(fs.readFileSync(settingsPath, "utf8"), "{ broken json");

    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { UserPromptSubmit: "nope" } }), "utf8");
    assert.throws(
      () => upsertHookClientConfig(client, { command: "node", args: ["/tmp/hook.cjs"] }),
      /Expected "hooks\.UserPromptSubmit" to be an array/
    );
    assert.throws(
      () => removeHookClientConfig(client),
      /Expected "hooks\.UserPromptSubmit" to be an array/
    );
    assert.equal(
      fs.readFileSync(settingsPath, "utf8"),
      JSON.stringify({ hooks: { UserPromptSubmit: "nope" } })
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("recall hook clients are plugin-declared and use the declared event", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-plugin-"));
  const settingsPath = path.join(tmpHome, ".acme-code", "settings.json");
  const pluginId = "acme-hook-test";
  const manifest = validateAgentPluginManifest(
    {
      id: pluginId,
      label: "Acme Code",
      hook: {
        label: "Acme Code CLI",
        format: "json-claude-settings",
        event: "CustomPrompt",
        configPath: "{homeDir}/.acme-code/settings.json",
        detectPaths: ["{homeDir}/.acme-code"]
      }
    },
    "test"
  );
  providerRegistry.register({
    manifest,
    source: "external",
    hooks: {
      hook: {
        resolvePaths: (env) => ({
          configPath: path.join(env.homeDir, ".acme-code", "settings.json"),
          detectPaths: [path.join(env.homeDir, ".acme-code")]
        })
      }
    }
  });
  try {
    const client = detectHookClients({ homeDir: tmpHome, platform: "darwin" }).find(
      (entry) => entry.id === pluginId
    );
    assert.ok(client, "expected plugin hook client");
    assert.equal(client.label, "Acme Code CLI");
    assert.equal(client.event, "CustomPrompt");
    assert.equal(client.configPath, settingsPath);

     upsertHookClientConfig(client, { command: "node", args: ["/tmp/hook.cjs"] }, { panelHome: tmpHome });
     const config = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
     assert.ok(Array.isArray(config.hooks.CustomPrompt));
     assert.equal(config.hooks.UserPromptSubmit, undefined);
     assert.equal(detectHookClients({ homeDir: tmpHome, platform: "darwin", panelHome: tmpHome }).find(
       (entry) => entry.id === pluginId
     )?.registered, true);

    providerRegistry.unregister(pluginId);
    const persisted = detectHookClients({ homeDir: tmpHome, platform: "darwin", panelHome: tmpHome }).find(
      (entry) => entry.id === pluginId
    );
    assert.ok(persisted, "expected persisted hook client after plugin unload");
    assert.equal(persisted.persisted, true);
    assert.equal(persisted.registered, true);
    assert.equal(removeHookClientConfig(persisted, { panelHome: tmpHome }), true);
    assert.equal(
      detectHookClients({ homeDir: tmpHome, platform: "darwin", panelHome: tmpHome }).some(
        (entry) => entry.id === pluginId
      ),
      false
    );
    assert.equal(fs.existsSync(settingsPath), true);
    const cleaned = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.deepEqual(cleaned, {});
  } finally {
    providerRegistry.unregister(pluginId);
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("persisted hook records are keyed by provider id when client ids collide", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-shared-"));
  const pluginIds = ["acme-hook-a", "acme-hook-b"];
  try {
    for (const pluginId of pluginIds) {
      const manifest = validateAgentPluginManifest(
        {
          id: pluginId,
          label: pluginId,
          hook: {
            clientId: "shared",
            format: "json-claude-settings",
            configPath: `{homeDir}/.${pluginId}/settings.json`
          }
        },
        "test"
      );
      providerRegistry.register({
        manifest,
        source: "external",
        hooks: {
          hook: {
            resolvePaths: (env) => ({
              configPath: path.join(env.homeDir, `.${pluginId}`, "settings.json"),
              detectPaths: [path.join(env.homeDir, `.${pluginId}`)]
            })
          }
        }
      });
      const client = detectHookClients({ homeDir: tmpHome, platform: "darwin" }).find(
        (entry) => entry.id === "shared" && entry.providerId === pluginId
      );
      assert.ok(client);
      upsertHookClientConfig(client, { command: "node", args: ["/tmp/hook.cjs"] }, { panelHome: tmpHome });
    }
    for (const pluginId of pluginIds) providerRegistry.unregister(pluginId);
    const persistedA = detectHookClients({ homeDir: tmpHome, platform: "darwin", panelHome: tmpHome }).find(
      (entry) => entry.id === "shared" && entry.providerId === "acme-hook-a"
    );
    const persistedB = detectHookClients({ homeDir: tmpHome, platform: "darwin", panelHome: tmpHome }).find(
      (entry) => entry.id === "shared" && entry.providerId === "acme-hook-b"
    );
    assert.ok(persistedA?.persisted);
    assert.ok(persistedB?.persisted);
    assert.equal(removeHookClientConfig(persistedA, { panelHome: tmpHome }), true);
    const remaining = detectHookClients({ homeDir: tmpHome, platform: "darwin", panelHome: tmpHome }).filter(
      (entry) => entry.id === "shared"
    );
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].providerId, "acme-hook-b");
  } finally {
    for (const pluginId of pluginIds) providerRegistry.unregister(pluginId);
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("recall hook command is platform-quoted and marked", () => {
  const spec = {
    command: "/Users/me/my node/bin/node",
    args: ["/Users/me/.agent-resume-panel/bin/agent-resume-hook.cjs", "--panel-home", "/Users/me/panel home"]
  };
  const posix = buildRecallHookCommand(spec, "darwin");
  assert.match(posix, /'\/Users\/me\/my node\/bin\/node'/);
  assert.match(posix, /--panel-home '\/Users\/me\/panel home'/);
  assert.match(posix, new RegExp(RECALL_HOOK_MARKER));
  const win = buildRecallHookCommand({ command: "C:\\Program Files\\nodejs\\node.exe", args: ["C:\\hooks\\hook.cjs"] }, "win32");
  assert.match(win, /"C:\\Program Files\\nodejs\\node\.exe"/);
  const winSpecial = buildRecallHookCommand({ command: "node", args: ["C:\\Users\\a&b\\hook.cjs", "100%"] }, "win32");
  assert.match(winSpecial, /"C:\\Users\\a&b\\hook\.cjs"/);
  assert.match(winSpecial, /"100%"/);
});

test("recall hook writers handle mcode, agy, alma, gemini, and pi/omp extensions", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agent-resume-hook-multi-"));
  try {
    const clients = detectHookClients({ homeDir: tmpHome, platform: "darwin" });
    const byId = (id) => {
      const found = clients.find((entry) => entry.id === id);
      assert.ok(found, `expected hook client ${id}`);
      return found;
    };
    const spec = {
      command: "/usr/local/bin/node",
      args: [
        "/tmp/panel/bin/agent-resume-hook.cjs",
        "--panel-home",
        "/tmp/panel",
        "--hook-format",
        "placeholder",
        "--hook-event",
        "placeholder",
        "--hook-provider",
        "demo"
      ]
    };

    // Gemini CLI uses BeforeAgent with matcher "*"
    fs.mkdirSync(path.join(tmpHome, ".gemini"), { recursive: true });
    const gemini = byId("gemini");
    upsertHookClientConfig(gemini, spec);
    const geminiCfg = JSON.parse(fs.readFileSync(gemini.configPath, "utf8"));
    assert.equal(geminiCfg.hooks.BeforeAgent[0].matcher, "*");
    assert.equal(removeHookClientConfig(gemini), true);

    // Antigravity preserves sibling hook definitions under ~/.gemini/config/hooks.json
    const agy = byId("antigravity");
    fs.mkdirSync(path.dirname(agy.configPath), { recursive: true });
    fs.writeFileSync(
      agy.configPath,
      JSON.stringify({ "other-hook": { SessionStart: [{ type: "command", command: "echo hi" }] } }),
      "utf8"
    );
    upsertHookClientConfig(agy, spec);
    let agyCfg = JSON.parse(fs.readFileSync(agy.configPath, "utf8"));
    assert.ok(agyCfg["other-hook"]);
    assert.equal(agyCfg["agent-resume-recall"].PreInvocation[0].timeout, 10);
    assert.equal(detectHookClients({ homeDir: tmpHome, platform: "darwin" }).find((c) => c.id === "antigravity")?.registered, true);
    assert.equal(removeHookClientConfig(agy), true);
    agyCfg = JSON.parse(fs.readFileSync(agy.configPath, "utf8"));
    assert.ok(agyCfg["other-hook"]);
    assert.equal(agyCfg["agent-resume-recall"], undefined);

    // Alma uses matcher ".*" and millisecond timeout
    const alma = byId("alma");
    upsertHookClientConfig(alma, spec);
    const almaCfg = JSON.parse(fs.readFileSync(alma.configPath, "utf8"));
    assert.equal(almaCfg.hooks["chat.message.willSend"][0].matcher, ".*");
    assert.equal(almaCfg.hooks["chat.message.willSend"][0].hooks[0].timeout, 10000);
    assert.equal(removeHookClientConfig(alma), true);

    // MiniMax Code requires top-level enabled: true and 0600 permissions
    const mcodePluginId = "mcode-hook-test";
    const mcodeManifest = validateAgentPluginManifest(
      {
        id: mcodePluginId,
        label: "MiniMax Code",
        hook: {
          format: "json-mcode-hooks",
          event: "UserPromptSubmit",
          configPath: "{homeDir}/.minimax/hooks.json",
          detectPaths: ["{homeDir}/.minimax"]
        }
      },
      "test"
    );
    providerRegistry.register({
      manifest: mcodeManifest,
      source: "external",
      hooks: {
        hook: {
          resolvePaths: (env) => ({
            configPath: path.join(env.homeDir, ".minimax", "hooks.json"),
            detectPaths: [path.join(env.homeDir, ".minimax")]
          })
        }
      }
    });
    try {
      const mcode = detectHookClients({ homeDir: tmpHome, platform: "darwin" }).find(
        (entry) => entry.id === mcodePluginId
      );
      assert.ok(mcode);
      upsertHookClientConfig(mcode, spec);
      const mcodeCfg = JSON.parse(fs.readFileSync(mcode.configPath, "utf8"));
      assert.equal(mcodeCfg.enabled, true);
      assert.equal(mcodeCfg.hooks.UserPromptSubmit[0].hooks[0].timeout, 5);
      if (process.platform !== "win32") {
        assert.equal(fs.statSync(mcode.configPath).mode & 0o777, 0o600);
      }
      assert.equal(removeHookClientConfig(mcode), true);
    } finally {
      providerRegistry.unregister(mcodePluginId);
    }

    // Pi & OMP write managed TS extensions with normalized hook args and refuse unmanaged clobber
    const omp = byId("omp");
    upsertHookClientConfig(omp, spec);
    const ompSrc = fs.readFileSync(omp.configPath, "utf8");
    assert.match(ompSrc, new RegExp(RECALL_HOOK_MARKER));
    assert.match(ompSrc, /OMPCODE/);
    assert.match(ompSrc, /"json-claude-settings"/);
    assert.match(ompSrc, /"UserPromptSubmit"/);
    assert.equal(detectHookClients({ homeDir: tmpHome, platform: "darwin" }).find((c) => c.id === "omp")?.registered, true);
    assert.equal(removeHookClientConfig(omp), true);
    assert.equal(fs.existsSync(omp.configPath), false);

    const pi = byId("pi");
    fs.mkdirSync(path.dirname(pi.configPath), { recursive: true });
    fs.writeFileSync(pi.configPath, "// user custom extension\n", "utf8");
    const piInvalid = detectHookClients({ homeDir: tmpHome, platform: "darwin" }).find((c) => c.id === "pi");
    assert.equal(piInvalid?.configInvalid, true);
    assert.throws(() => upsertHookClientConfig(piInvalid, spec), /unmanaged extension/);
    assert.throws(() => removeHookClientConfig(piInvalid), /unmanaged extension/);

    // OpenCode writes a managed ESM plugin using chat.message and synthetic TextPart
    const opencode = detectHookClients({ homeDir: tmpHome, xdgConfigHome: path.join(tmpHome, ".config"), platform: "darwin" }).find(
      (entry) => entry.id === "opencode"
    );
    assert.ok(opencode, "expected opencode hook client");
    upsertHookClientConfig(opencode, spec);
    const ocSrc = fs.readFileSync(opencode.configPath, "utf8");
    assert.match(ocSrc, new RegExp(RECALL_HOOK_MARKER));
    assert.match(ocSrc, /"chat\.message"/);
    assert.match(ocSrc, /synthetic: true/);
    assert.equal(removeHookClientConfig(opencode), true);
    assert.equal(fs.existsSync(opencode.configPath), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
