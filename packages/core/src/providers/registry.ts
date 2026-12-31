import { expandHome } from "../pathUtils";
import {
  RESERVED_PLUGIN_SETTING_KEYS,
  getPluginPhysicalSettingKeys
} from "../plugins/settings";
import type {
  AgentCliHandoffContext,
  AgentPlugin,
  AgentPluginManifest
} from "./types";

export class ProviderRegistry {
  private readonly plugins = new Map<string, AgentPlugin>();
  private readonly order: string[] = [];

  register(plugin: AgentPlugin, options?: { replace?: boolean }): void {
    const id = plugin.manifest.id.trim();
    if (!id) {
      throw new Error("AgentPlugin manifest.id must be a non-empty string.");
    }
    const keys = getPluginPhysicalSettingKeys(plugin.manifest);
    const seen = new Set<string>();
    for (const key of keys) {
      if (RESERVED_PLUGIN_SETTING_KEYS.has(key)) {
        throw new Error(`AgentPlugin "${id}" uses reserved setting key "${key}".`);
      }
      if (seen.has(key)) {
        throw new Error(`AgentPlugin "${id}" declares duplicate setting key "${key}".`);
      }
      seen.add(key);
      for (const existing of this.plugins.values()) {
        if (existing.manifest.id === id) {
          continue;
        }
        if (getPluginPhysicalSettingKeys(existing.manifest).includes(key)) {
          throw new Error(
            `AgentPlugin "${id}" setting key "${key}" conflicts with plugin "${existing.manifest.id}".`
          );
        }
      }
    }
    if (this.plugins.has(id)) {
      if (!options?.replace) {
        throw new Error(`AgentPlugin "${id}" is already registered.`);
      }
      this.plugins.set(id, plugin);
      return;
    }
    this.plugins.set(id, plugin);
    this.order.push(id);
  }

  unregister(id: string): boolean {
    if (!this.plugins.delete(id)) {
      return false;
    }
    const idx = this.order.indexOf(id);
    if (idx >= 0) {
      this.order.splice(idx, 1);
    }
    return true;
  }

  get(id: string): AgentPlugin | undefined {
    return this.plugins.get(id);
  }

  has(id: string): boolean {
    return this.plugins.has(id);
  }

  all(): AgentPlugin[] {
    return this.order.map((id) => this.plugins.get(id)!).filter(Boolean);
  }

  manifests(): AgentPluginManifest[] {
    return this.all().map((p) => p.manifest);
  }

  ids(): string[] {
    return [...this.order];
  }

  syncable(): AgentPlugin[] {
    return this.all().filter((p) => p.manifest.capabilities.sync);
  }

  acpPlugins(): AgentPlugin[] {
    return this.all().filter((p) => Boolean(p.manifest.acp));
  }

  handoffTargets(): AgentPlugin[] {
    return this.all().filter(
      (p) =>
        p.manifest.capabilities.handoffCli ||
        p.manifest.capabilities.handoffAcp ||
        Boolean(p.manifest.capabilities.handoffCustomChannel)
    );
  }

  mcpPlugins(): AgentPlugin[] {
    return this.all().filter((p) => Boolean(p.manifest.mcp));
  }

  hookPlugins(): AgentPlugin[] {
    return this.all().filter((p) => Boolean(p.manifest.hook));
  }

  newSessionPlugins(): AgentPlugin[] {
    return this.all().filter((p) => p.manifest.capabilities.newSession);
  }

  defaultNewSessionProviderId(): string {
    const plugins = this.newSessionPlugins();
    return (
      plugins.find((plugin) => plugin.manifest.defaultNewSession)?.manifest.id ??
      plugins[0]?.manifest.id ??
      "acp"
    );
  }

  defaultAcpProviderId(): string {
    const plugins = this.acpPlugins();
    return (
      plugins.find((plugin) => plugin.manifest.defaultAcp)?.manifest.id ??
      plugins[0]?.manifest.id ??
      "claude"
    );
  }

  labelOf(id: string): string {
    return this.plugins.get(id)?.manifest.label ?? id;
  }

  /** Match a normalized lowercase terminal/app label against registered provider alias rules. */
  matchAlias(normalized: string): string | undefined {
    const norm = normalized.trim().toLowerCase();
    if (!norm) {
      return undefined;
    }
    const exact = this.plugins.get(norm);
    if (exact) {
      return exact.manifest.id;
    }
    const all = this.all();
    const ordered = [
      ...all.filter((plugin) => plugin.source === "external"),
      ...all.filter((plugin) => plugin.source !== "external")
    ];
    for (const plugin of ordered) {
      const rules = plugin.manifest.aliases;
      if (!rules?.length) {
        continue;
      }
      for (const rule of rules) {
        if (rule.match === "includes" && norm.includes(rule.token)) {
          return plugin.manifest.id;
        }
        if (rule.match === "word" && (norm === rule.token || norm.startsWith(`${rule.token} `))) {
          return plugin.manifest.id;
        }
      }
    }
    return undefined;
  }

  /** Resolve a provider's home directory, honoring custom resolver, envVar, or defaultPath. */
  resolveHome(
    id: string,
    configured?: string,
    env: NodeJS.ProcessEnv = process.env
  ): string | undefined {
    const plugin = this.plugins.get(id);
    const home = plugin?.manifest.home;
    if (!plugin || !home) {
      return undefined;
    }
    if (plugin.hooks.resolveHome) {
      return plugin.hooks.resolveHome(configured, env);
    }
    const trimmed = configured?.trim();
    if (trimmed && trimmed !== home.defaultPath) {
      return expandHome(trimmed);
    }
    if (home.envVar) {
      const fromEnv = env[home.envVar]?.trim();
      if (fromEnv) {
        return expandHome(fromEnv);
      }
    }
    return expandHome(home.defaultPath);
  }

  /** Build resume command via registered plugin CLI hooks/spec. */
  buildResumeCommand(session: { provider: string; id: string; projectPath: string }): string {
    const plugin = this.plugins.get(session.provider);
    if (plugin?.manifest.cli?.resumeUnsupportedMessage) {
      throw new Error(plugin.manifest.cli.resumeUnsupportedMessage);
    }
    if (plugin?.hooks.cli?.buildResumeCommand) {
      return plugin.hooks.cli.buildResumeCommand(session);
    }
    throw new Error(`Resume command is not supported for ${session.provider}.`);
  }

  /** Build optional one-shot resume + follow-up command when supported by the provider plugin. */
  buildResumeFollowUpCommand(
    session: { provider: string; id: string; projectPath: string },
    prompt: string,
    handoffFilePath?: string
  ): string | undefined {
    const plugin = this.plugins.get(session.provider);
    if (plugin?.manifest.cli?.resumeUnsupportedMessage) {
      return undefined;
    }
    if (plugin?.hooks.cli?.buildResumeFollowUpCommand) {
      return plugin.hooks.cli.buildResumeFollowUpCommand(session, prompt, handoffFilePath);
    }
    return undefined;
  }

  /** Build new session command via registered plugin CLI hooks/spec. */
  buildNewSessionCommand(provider: string, projectPath: string): string {
    const plugin = this.plugins.get(provider);
    if (plugin?.hooks.cli?.buildNewSessionCommand) {
      return plugin.hooks.cli.buildNewSessionCommand(projectPath);
    }
    throw new Error(`New terminal sessions are not supported for ${provider}.`);
  }

  /** Build CLI handoff command via registered plugin CLI hooks/spec. */
  buildHandoffCliCommand(provider: string, ctx: AgentCliHandoffContext): string {
    const plugin = this.plugins.get(provider);
    if (plugin?.hooks.cli?.buildHandoffCommand) {
      return plugin.hooks.cli.buildHandoffCommand(ctx);
    }
    throw new Error(`CLI handoff is not supported for ${provider}.`);
  }

  /** Remove all external plugins (useful when reloading panelHome/plugins). */
  clearExternalPlugins(): void {
    for (const plugin of this.all()) {
      if (plugin.source === "external") {
        this.unregister(plugin.manifest.id);
      }
    }
  }
}

export const providerRegistry = new ProviderRegistry();
