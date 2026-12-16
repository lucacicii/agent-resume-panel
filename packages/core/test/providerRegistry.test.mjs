import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  BUILTIN_AGENT_PLUGINS,
  PluginManager,
  ProviderRegistry,
  providerRegistry,
  readPluginStoreState,
  registerBuiltinAgentPlugins,
  writeGeneratedExternalPlugin
} from "../dist/index.js";

function writeCodePlugin(panelHome, manifest, hooksCode = "const hooks = {};") {
  const version = manifest.version ?? "1.0.0";
  const dir = path.join(panelHome, "plugins", manifest.id, version);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  fs.writeFileSync(
    path.join(dir, "plugin.cjs"),
    `const manifest = require("./manifest.json");\n${hooksCode}\nmodule.exports = { manifest, hooks };\n`,
    "utf8"
  );
  return dir;
}

test("built-in providerRegistry exposes all canonical providers and metadata", () => {
  const ids = providerRegistry.ids();
  assert.deepEqual(ids, [
    "codex",
    "claude",
    "agy",
    "grok",
    "opencode",
    "pi",
    "prime",
    "omp",
    "cursor",
    "cursor-ide",
    "alma",
    "chat"
  ]);
  assert.equal(BUILTIN_AGENT_PLUGINS.length, 12);

  // Syncable excludes virtual "chat" provider
  assert.equal(providerRegistry.syncable().length, 11);
  assert.ok(!providerRegistry.syncable().some((p) => p.manifest.id === "chat"));

  // ACP providers
  assert.deepEqual(
    providerRegistry.acpPlugins().map((p) => p.manifest.id),
    ["codex", "claude", "agy", "grok", "opencode", "pi", "prime", "omp"]
  );
});

test("providerRegistry alias matching covers all built-in terminal labels", () => {
  assert.equal(providerRegistry.matchAlias("claude-code"), "claude");
  assert.equal(providerRegistry.matchAlias("codex"), "codex");
  assert.equal(providerRegistry.matchAlias("agy"), "agy");
  assert.equal(providerRegistry.matchAlias("antigravity"), "agy");
  assert.equal(providerRegistry.matchAlias("Grok Build"), "grok");
  assert.equal(providerRegistry.matchAlias("opencode"), "opencode");
  assert.equal(providerRegistry.matchAlias("pi"), "pi");
  assert.equal(providerRegistry.matchAlias("pi --session abc"), "pi");
  assert.equal(providerRegistry.matchAlias("omp"), "omp");
  assert.equal(providerRegistry.matchAlias("prime-agent"), "prime");
  assert.equal(providerRegistry.matchAlias("cursor-agent"), "cursor");
  assert.equal(providerRegistry.matchAlias("unknown-shell"), undefined);
});

test("providerRegistry builds CLI resume, newSession, and handoff commands", () => {
  assert.equal(
    providerRegistry.buildResumeCommand({
      provider: "codex",
      id: "sess-1",
      projectPath: "/tmp/my repo"
    }),
    "codex resume --cd '/tmp/my repo' 'sess-1'"
  );
  assert.equal(
    providerRegistry.buildNewSessionCommand("omp", "/tmp/repo"),
    "omp"
  );
  assert.throws(
    () =>
      providerRegistry.buildResumeCommand({
        provider: "cursor-ide",
        id: "x",
        projectPath: "/tmp/repo"
      }),
    /cannot be resumed by command/
  );
  assert.equal(
    providerRegistry.buildHandoffCliCommand("pi", {
      projectPath: "/tmp/repo",
      composedMessage: "continue",
      handoffFilePath: "/tmp/handoff.md",
      useInline: false,
      prompt: "read file"
    }),
    "pi @/tmp/handoff.md"
  );
});

test("PluginManager loads approved code plugins and never overwrites built-ins", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arp-plugins-test-"));
  try {
    const fakeAgentHome = path.join(tmpDir, "myagent-home");
    fs.mkdirSync(path.join(fakeAgentHome, "sessions"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeAgentHome, "sessions", "s1.jsonl"),
      JSON.stringify({ cwd: "/tmp/demo", title: "External Demo Session" }) + "\n",
      "utf8"
    );

    const myagentDir = writeCodePlugin(tmpDir, {
      id: "myagent",
      label: "My Agent",
      aliases: [{ match: "includes", token: "myagent" }],
      home: { settingKey: "myagentHome", defaultPath: fakeAgentHome },
      cli: {
        resumeTemplate: "myagent --resume {id} --cwd {cwd}",
        newSessionTemplate: "myagent --cwd {cwd}",
        handoffTemplate: "myagent --prompt {prompt}"
      },
      acp: { launch: { command: "myagent", args: ["acp"] } },
      sync: { kind: "jsonl", sessionsSubdir: "sessions" }
    });
    writeCodePlugin(tmpDir, { id: "codex", label: "Hijack Codex" });

    const reg = new ProviderRegistry();
    registerBuiltinAgentPlugins(reg);
    const manager = new PluginManager({
      panelHome: tmpDir,
      registry: reg,
      host: "extension",
      requestApproval: () => true
    });
    const report = await manager.reload();

    assert.deepEqual(report.loaded, ["myagent"]);
    assert.equal(report.warnings.length, 1);
    assert.match(report.warnings[0], /conflicts with built-in/);

    const plugin = reg.get("myagent");
    assert.ok(plugin);
    assert.equal(plugin.manifest.label, "My Agent");
    assert.equal(reg.matchAlias("myagent-cli"), "myagent");
    assert.equal(
      reg.buildResumeCommand({ provider: "myagent", id: "s1", projectPath: "/tmp/demo" }),
      "myagent --resume 's1' --cwd '/tmp/demo'"
    );
    assert.deepEqual(plugin.manifest.acp?.launch, { command: "myagent", args: ["acp"] });

    const syncRes = await plugin.hooks.sync({
      homePath: fakeAgentHome,
      panelHome: tmpDir,
      options: {},
      knownAcpSessionIds: new Set()
    });
    assert.equal(syncRes.sessions.length, 1);
    assert.equal(syncRes.sessions[0].id, "s1");
    assert.equal(syncRes.sessions[0].title, "External Demo Session");
    assert.equal(syncRes.sessions[0].projectPath, "/tmp/demo");

    fs.rmSync(path.dirname(myagentDir), { recursive: true, force: true });
    const reloadReport = await manager.reload();
    assert.deepEqual(reloadReport.loaded, []);
    assert.equal(reg.get("myagent"), undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PluginManager rejects invalid manifests without approving them", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arp-plugins-invalid-"));
  try {
    const writeInvalid = (id, manifest) => {
      const dir = path.join(tmpDir, "plugins", id, "1.0.0");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest), "utf8");
      fs.writeFileSync(path.join(dir, "plugin.cjs"), "module.exports = { manifest: {}, hooks: {} };\n", "utf8");
    };
    writeInvalid("nohome", { id: "nohome", label: "No Home", sync: { kind: "jsonl" } });
    writeInvalid("badtpl", {
      id: "badtpl",
      label: "Bad Tpl",
      cli: { resumeTemplate: "badtpl --resume {sessionId}" }
    });
    writeInvalid("constructor", { id: "constructor", label: "Evil" });
    writeInvalid("badicon", { id: "badicon", label: "Bad Icon", icon: { file: "../../package.json" } });

    const reg = new ProviderRegistry();
    registerBuiltinAgentPlugins(reg);
    const manager = new PluginManager({
      panelHome: tmpDir,
      registry: reg,
      host: "extension",
      requestApproval: () => true
    });
    const report = await manager.reload();

    assert.deepEqual(report.loaded, []);
    assert.equal(report.warnings.length, 4);
    assert.ok(report.warnings.some((w) => /requires home\.defaultPath/.test(w)));
    assert.ok(report.warnings.some((w) => /Unknown template placeholder "\{sessionId\}"/.test(w)));
    assert.ok(report.warnings.some((w) => /Invalid plugin id/.test(w)));
    assert.ok(report.warnings.some((w) => /Invalid icon\.file/.test(w)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("generated plugin stays pending until approved, skips unchanged declined prompts, and re-prompts on content changes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arp-plugins-generated-"));
  try {
    await assert.rejects(
      () =>
        writeGeneratedExternalPlugin(tmpDir, {
          id: "badver",
          name: "Bad Version",
          label: "Bad Version",
          version: ".."
        }),
      /Invalid plugin version/
    );
    const written = await writeGeneratedExternalPlugin(tmpDir, {
      id: "genagent",
      name: "Gen Agent",
      label: "Gen Agent",
      newSessionActionId: "newExternalSession.genagent",
      aliases: [{ match: "word", token: "genagent" }],
      cli: { resumeTemplate: "genagent resume {id} --cwd {cwd}" },
      home: { settingKey: "genagentHome", defaultPath: "~/.genagent" },
      sync: { kind: "jsonl", sessionsSubdir: "sessions" }
    });
    assert.equal(written.manifest.id, "genagent");
    assert.equal(written.manifest.newSessionActionId, "newExternalSession.genagent");
    assert.ok(fs.existsSync(path.join(written.dir, "manifest.json")));
    assert.ok(fs.existsSync(path.join(written.dir, "plugin.cjs")));
    assert.ok(fs.existsSync(path.join(written.dir, "assets", "genagent.svg")));
    assert.match(fs.readFileSync(path.join(written.dir, "plugin.cjs"), "utf8"), /require\("\.\/manifest\.json"\)/);
    assert.equal(readPluginStoreState(tmpDir).pending.genagent?.reason, "awaiting-approval");

    const reg = new ProviderRegistry();
    registerBuiltinAgentPlugins(reg);
    let prompts = 0;
    let allow = false;
    const manager = new PluginManager({
      panelHome: tmpDir,
      registry: reg,
      host: "extension",
      requestApproval: () => {
        prompts += 1;
        return allow;
      }
    });
    const pendingReport = await manager.reload();
    assert.deepEqual(pendingReport.loaded, []);
    assert.equal(pendingReport.pending.length, 1);
    assert.equal(prompts, 1);
    assert.equal(reg.get("genagent"), undefined);

    const stillPending = await manager.reload();
    assert.deepEqual(stillPending.loaded, []);
    assert.equal(stillPending.pending.length, 1);
    assert.equal(prompts, 1);

    fs.appendFileSync(path.join(written.dir, "plugin.cjs"), "\n// tampered\n");
    allow = true;
    const approvedReport = await manager.reload();
    assert.deepEqual(approvedReport.loaded, ["genagent"]);
    assert.equal(reg.matchAlias("genagent --session 1"), "genagent");
    assert.equal(prompts, 2);

    const reloaded = await manager.reload();
    assert.deepEqual(reloaded.loaded, ["genagent"]);
    assert.equal(prompts, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("headless reload leaves fresh plugin awaiting-approval so extension still prompts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arp-plugins-headless-"));
  try {
    const written = await writeGeneratedExternalPlugin(tmpDir, {
      id: "headlessagent",
      name: "Headless Agent",
      label: "Headless Agent",
      home: { settingKey: "headlessHome", defaultPath: "~/.headless" }
    });
    const headlessReg = new ProviderRegistry();
    registerBuiltinAgentPlugins(headlessReg);
    const headlessManager = new PluginManager({
      panelHome: tmpDir,
      registry: headlessReg,
      host: "mcp"
    });
    const headlessReport = await headlessManager.reload();
    assert.deepEqual(headlessReport.loaded, []);
    assert.equal(headlessReport.pending.length, 1);
    assert.equal(headlessReg.get("headlessagent"), undefined);
    assert.equal(readPluginStoreState(tmpDir).pending.headlessagent?.reason, "awaiting-approval");
    assert.equal(readPluginStoreState(tmpDir).plugins.headlessagent, undefined);
    assert.ok(fs.existsSync(path.join(written.dir, "manifest.json")));

    const extensionReg = new ProviderRegistry();
    registerBuiltinAgentPlugins(extensionReg);
    let prompts = 0;
    const extensionManager = new PluginManager({
      panelHome: tmpDir,
      registry: extensionReg,
      host: "extension",
      requestApproval: () => {
        prompts += 1;
        return true;
      }
    });
    const extensionReport = await extensionManager.reload();
    assert.equal(prompts, 1);
    assert.deepEqual(extensionReport.loaded, ["headlessagent"]);
    assert.ok(extensionReg.get("headlessagent"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PluginManager keeps enabled state and disables plugins across reloads", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arp-plugins-reload-"));
  try {
    const pluginDir = writeCodePlugin(tmpDir, {
      id: "grok-enterprise",
      label: "Grok Enterprise",
      aliases: [{ match: "includes", token: "grok" }],
      cli: { newSessionTemplate: "grok-enterprise --cwd {cwd}" }
    });

    const reg = new ProviderRegistry();
    registerBuiltinAgentPlugins(reg);
    const manager = new PluginManager({
      panelHome: tmpDir,
      registry: reg,
      host: "extension",
      requestApproval: () => true
    });
    const first = await manager.reload();
    assert.deepEqual(first.loaded, ["grok-enterprise"]);
    const plugin = reg.get("grok-enterprise");
    assert.equal(plugin.manifest.newSessionActionId, "newExternalSession.grok-enterprise");
    assert.equal(reg.matchAlias("grok"), "grok");
    assert.equal(reg.matchAlias("grok-enterprise"), "grok-enterprise");

    manager.setPluginEnabled("grok-enterprise", false);
    const disabled = await manager.reload();
    assert.deepEqual(disabled.loaded, []);
    assert.equal(reg.get("grok-enterprise"), undefined);
    assert.equal(manager.listPlugins().find((p) => p.id === "grok-enterprise")?.status, "disabled");

    fs.writeFileSync(path.join(pluginDir, "manifest.json"), "{ not valid json", "utf8");
    const broken = await manager.reload();
    assert.deepEqual(broken.loaded, []);
    assert.ok(broken.warnings.some((w) => /Failed to parse/.test(w)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("plugin loader rejects entry paths escaping the plugin directory and handles spaces/# in paths", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arp-plugins-paths-"));
  try {
    const evilDir = path.join(tmpDir, "plugins", "evil", "1.0.0");
    const siblingDir = path.join(tmpDir, "plugins", "evil-evil");
    fs.mkdirSync(evilDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(path.join(siblingDir, "p.cjs"), "module.exports = { manifest: {}, hooks: {} };\n", "utf8");
    fs.writeFileSync(
      path.join(evilDir, "package.json"),
      JSON.stringify({ main: "../evil-evil/p.cjs" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(evilDir, "manifest.json"),
      JSON.stringify({ id: "evil", label: "Evil" }),
      "utf8"
    );
    const spacedDir = path.join(tmpDir, "plugins", "spaced", "1.0.0 # copy");
    fs.mkdirSync(spacedDir, { recursive: true });
    fs.writeFileSync(
      path.join(spacedDir, "manifest.json"),
      JSON.stringify({ id: "spaced", label: "Spaced" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(spacedDir, "plugin.cjs"),
      'const manifest = require("./manifest.json");\nmodule.exports = { manifest, hooks: {} };\n',
      "utf8"
    );

    const reg = new ProviderRegistry();
    registerBuiltinAgentPlugins(reg);
    const manager = new PluginManager({
      panelHome: tmpDir,
      registry: reg,
      host: "mcp",
      requestApproval: () => true
    });
    const report = await manager.reload();
    assert.deepEqual(report.loaded, ["spaced"]);
    assert.equal(reg.get("spaced")?.manifest.id, "spaced");
    assert.ok(report.warnings.some((w) => /No plugin code entry found/.test(w)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("every built-in plugin has valid icon assets and matching extension manifest declarations", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
  const agentsResourcesDir = path.join(repoRoot, "apps", "extension", "resources", "agents");
  const pkgJson = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "apps", "extension", "package.json"), "utf8")
  );
  const commands = new Set((pkgJson.contributes?.commands ?? []).map((c) => c.command));
  const configProps = new Set(Object.keys(pkgJson.contributes?.configuration?.properties ?? {}));
  assert.ok(
    configProps.has("agentResume.plugins.autoApproveGenerated"),
    "Missing config agentResume.plugins.autoApproveGenerated in apps/extension/package.json"
  );
  for (const baseManifest of ["base.marketplace.json", "base.openvsx.json"]) {
    const base = JSON.parse(fs.readFileSync(path.join(repoRoot, "apps", "extension", "manifest", baseManifest), "utf8"));
    assert.ok(
      base.contributes?.configuration?.properties?.["agentResume.plugins.autoApproveGenerated"],
      `Missing agentResume.plugins.autoApproveGenerated in ${baseManifest}`
    );
  }

  for (const plugin of BUILTIN_AGENT_PLUGINS) {
    const { id, icon, newSessionActionId, home } = plugin.manifest;
    if (id !== "chat") {
      if (icon.kind === "themed") {
        assert.ok(
          fs.existsSync(path.join(agentsResourcesDir, "light", icon.file)),
          `Missing light icon for ${id}: light/${icon.file}`
        );
        assert.ok(
          fs.existsSync(path.join(agentsResourcesDir, "dark", icon.file)),
          `Missing dark icon for ${id}: dark/${icon.file}`
        );
      } else {
        assert.ok(
          fs.existsSync(path.join(agentsResourcesDir, icon.file)),
          `Missing icon for ${id}: ${icon.file}`
        );
      }
    }
    if (newSessionActionId) {
      assert.ok(
        commands.has(`agentResume.${newSessionActionId}`),
        `Missing command agentResume.${newSessionActionId} in apps/extension/package.json`
      );
    }
    if (home?.settingKey) {
      assert.ok(
        configProps.has(`agentResume.${home.settingKey}`),
        `Missing config agentResume.${home.settingKey} in apps/extension/package.json`
      );
    }
  }
});
