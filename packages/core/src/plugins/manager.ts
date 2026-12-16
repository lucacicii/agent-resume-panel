import * as fs from "node:fs";
import * as path from "node:path";
import { hashPluginDirectory, loadAgentPluginFromDirectory } from "./loader";
import { validateAgentPluginManifest } from "./manifest";
import {
  listInstalledPluginDirs,
  pluginDirs,
  readPluginStoreState,
  removeActivePluginVersion,
  removePluginVersion,
  writePluginStoreState,
  type InstalledPluginDir,
  type PluginStoreState
} from "./store";
import type { AgentPluginContext, AgentPluginManifest, ResolvedAgentPlugin } from "../providers/types";
import type { ProviderRegistry } from "../providers/registry";

export interface PluginLoadInfo {
  id: string;
  version: string;
  contentHash: string;
  dir: string;
  entryPath?: string;
  manifest?: AgentPluginManifest;
}

export interface PluginLoadReport {
  loaded: string[];
  warnings: string[];
  pending: PluginLoadInfo[];
}

export interface PluginManagerOptions {
  panelHome: string;
  registry: ProviderRegistry;
  host: AgentPluginContext["host"];
  /** Return true to trust and load this plugin content hash. Called only for new/changed content. */
  requestApproval?: (info: PluginLoadInfo) => Promise<boolean> | boolean;
  log?: (message: string) => void;
}

export interface PluginManagerEntry {
  id: string;
  label: string;
  version: string;
  dir: string;
  active: boolean;
  status: "loaded" | "pending" | "disabled" | "error" | "builtin-conflict";
  error?: string;
  manifest?: AgentPluginManifest;
  contentHash?: string;
}

function readSidecarManifest(dir: string): AgentPluginManifest | undefined {
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestPath)) return undefined;
  try {
    return validateAgentPluginManifest(JSON.parse(fs.readFileSync(manifestPath, "utf8")), manifestPath);
  } catch {
    return undefined;
  }
}

export class PluginManager {
  private readonly options: PluginManagerOptions;
  private externalPlugins: ResolvedAgentPlugin[] = [];

  constructor(options: PluginManagerOptions) {
    this.options = options;
  }

  private state(): PluginStoreState {
    return readPluginStoreState(this.options.panelHome);
  }

  private saveState(state: PluginStoreState): void {
    writePluginStoreState(this.options.panelHome, state);
  }

  private candidateDirs(): InstalledPluginDir[] {
    return listInstalledPluginDirs(this.options.panelHome).filter((d) => d.active);
  }

  private inspect(dir: InstalledPluginDir): PluginLoadInfo {
    const actualDir = dir.dir;
    const manifestPath = path.join(actualDir, "manifest.json");
    let manifest: AgentPluginManifest | undefined;
    if (fs.existsSync(manifestPath)) {
      let raw: unknown;
      try {
        raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      } catch (error) {
        throw new Error(`Failed to parse ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
      manifest = validateAgentPluginManifest(raw, manifestPath);
    }
    const contentHash = fs.existsSync(actualDir) ? hashPluginDirectory(actualDir) : "";
    return {
      id: manifest?.id ?? dir.id,
      version: manifest?.version ?? dir.version,
      contentHash,
      dir: actualDir,
      manifest
    };
  }

  async reload(): Promise<PluginLoadReport> {
    await this.disposeExternalPlugins();
    const report: PluginLoadReport = { loaded: [], warnings: [], pending: [] };
    const state = this.state();
    let stateChanged = false;
    for (const dir of this.candidateDirs()) {
      try {
        const info = this.inspect(dir);
        if (!info.manifest) {
          throw new Error("missing or invalid manifest.json sidecar");
        }
        const preexisting = this.options.registry.get(info.id);
        if (preexisting && preexisting.source !== "external") {
          report.warnings.push(`Skipped external plugin "${info.id}": conflicts with built-in provider.`);
          continue;
        }
        const record = state.plugins[info.id];
        if (record && !record.enabled) {
          continue;
        }
        const trusted = Boolean(record?.approved && record.version === info.version && record.contentHash === info.contentHash);
        if (!trusted) {
          const pendingRecord = state.pending[info.id];
          const pendingUnchanged =
            pendingRecord &&
            pendingRecord.version === info.version &&
            pendingRecord.contentHash === info.contentHash &&
            pendingRecord.dir === info.dir &&
            (!this.options.requestApproval || pendingRecord.reason === "declined");
          if (pendingUnchanged) {
            report.pending.push(info);
            continue;
          }
          let approved = false;
          if (this.options.requestApproval) {
            try {
              approved = await this.options.requestApproval(info);
            } catch (error) {
              report.warnings.push(
                `Plugin "${info.id}" approval failed: ${error instanceof Error ? error.message : String(error)}`
              );
            }
          }
          if (!approved) {
            report.pending.push(info);
            state.pending[info.id] = {
              version: info.version,
              contentHash: info.contentHash,
              dir: info.dir,
              reason: this.options.requestApproval ? "declined" : "awaiting-approval"
            };
            stateChanged = true;
            continue;
          }
          state.plugins[info.id] = {
            version: info.version,
            contentHash: info.contentHash,
            approved: true,
            enabled: true
          };
          delete state.pending[info.id];
          stateChanged = true;
        }
        const loaded = await loadAgentPluginFromDirectory(info.dir, {
          panelHome: this.options.panelHome,
          host: this.options.host,
          log: this.options.log
        });
        const loadedExisting = this.options.registry.get(loaded.manifest.id);
        if (loadedExisting && loadedExisting.source !== "external") {
          report.warnings.push(
            `Skipped external plugin "${loaded.manifest.id}": conflicts with built-in provider.`
          );
          continue;
        }
        if (loadedExisting) {
          this.options.registry.unregister(loaded.manifest.id);
        }
        const resolved: ResolvedAgentPlugin = {
          manifest: loaded.manifest,
          hooks: loaded.hooks,
          source: "external",
          externalSourcePath: loaded.entryPath,
          dir: loaded.dir,
          contentHash: loaded.contentHash
        };
        this.options.registry.register(resolved, { replace: true });
        this.externalPlugins.push(resolved);
        report.loaded.push(resolved.manifest.id);
        if (
          state.plugins[resolved.manifest.id]?.contentHash !== loaded.contentHash ||
          state.plugins[resolved.manifest.id]?.version !== loaded.manifest.version
        ) {
          state.plugins[resolved.manifest.id] = {
            version: loaded.manifest.version,
            contentHash: loaded.contentHash,
            approved: true,
            enabled: true
          };
          stateChanged = true;
        }
      } catch (error) {
        report.warnings.push(
          `Skipped external plugin ${dir.dir}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    if (stateChanged) {
      this.saveState(state);
    }
    return report;
  }

  listPlugins(): PluginManagerEntry[] {
    const state = this.state();
    return this.candidateDirs().map((dir) => {
      try {
        const info = this.inspect(dir);
        const record = state.plugins[info.id];
        const loaded = this.externalPlugins.some((p) => p.manifest.id === info.id);
        const builtinConflict = (() => {
          const existing = this.options.registry.get(info.id);
          return Boolean(existing && existing.source !== "external");
        })();
        const status: PluginManagerEntry["status"] = builtinConflict
          ? "builtin-conflict"
          : loaded
            ? "loaded"
            : record && !record.enabled
              ? "disabled"
              : record?.approved && record.contentHash === info.contentHash
                ? "loaded"
                : "pending";
        return {
          id: info.id,
          label: info.manifest?.label ?? info.id,
          version: info.version,
          dir: dir.dir,
          active: dir.active,
          status,
          manifest: info.manifest,
          contentHash: info.contentHash
        };
      } catch (error) {
        return {
          id: dir.id,
          label: dir.id,
          version: dir.version,
          dir: dir.dir,
          active: dir.active,
          status: "error" as const,
          error: error instanceof Error ? error.message : String(error)
        };
      }
    });
  }

  approvePlugin(id: string, version: string, contentHash: string): void {
    const state = this.state();
    state.plugins[id] = { version, contentHash, approved: true, enabled: true };
    delete state.pending[id];
    this.saveState(state);
  }

  setPluginEnabled(id: string, enabled: boolean): void {
    const state = this.state();
    const record = state.plugins[id];
    if (!record) return;
    record.enabled = enabled;
    this.saveState(state);
  }

  async removePlugin(id: string, version?: string): Promise<void> {
    await removePluginVersion(this.options.panelHome, id, version);
    if (!version) {
      removeActivePluginVersion(this.options.panelHome, id);
      const state = this.state();
      delete state.plugins[id];
      delete state.pending[id];
      this.saveState(state);
    }
  }

  getGeneratedDir(): string {
    return pluginDirs(this.options.panelHome).generatedDir;
  }

  private async disposeExternalPlugins(): Promise<void> {
    for (const plugin of this.externalPlugins.splice(0)) {
      try {
        await plugin.hooks.dispose?.();
      } catch {
        // ignore dispose errors
      }
      this.options.registry.unregister(plugin.manifest.id);
    }
  }

  async dispose(): Promise<void> {
    await this.disposeExternalPlugins();
  }
}
