import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

export interface PluginApprovalRecord {
  version: string;
  contentHash: string;
  approved: boolean;
  enabled: boolean;
}

export interface PluginStoreState {
  version: 1;
  plugins: Record<string, PluginApprovalRecord>;
  pending: Record<string, { version: string; contentHash: string; dir: string; reason: string }>;
}

export interface PluginsDirs {
  pluginsRoot: string;
  statePath: string;
  generatedDir: string;
}

export function pluginDirs(panelHome: string): PluginsDirs {
  const pluginsRoot = path.join(panelHome, "plugins");
  return {
    pluginsRoot,
    statePath: path.join(panelHome, "plugins-state.json"),
    generatedDir: path.join(panelHome, "generated-plugins")
  };
}

export function readPluginStoreState(panelHome: string): PluginStoreState {
  const { statePath } = pluginDirs(panelHome);
  if (!fs.existsSync(statePath)) {
    return { version: 1, plugins: {}, pending: {} };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8")) as Partial<PluginStoreState>;
    return {
      version: 1,
      plugins: raw.plugins && typeof raw.plugins === "object" ? raw.plugins : {},
      pending: raw.pending && typeof raw.pending === "object" ? raw.pending : {}
    };
  } catch {
    return { version: 1, plugins: {}, pending: {} };
  }
}

export function writePluginStoreState(panelHome: string, state: PluginStoreState): void {
  const { statePath, pluginsRoot } = pluginDirs(panelHome);
  fs.mkdirSync(pluginsRoot, { recursive: true });
  const tmp = `${statePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, statePath);
}

export interface InstalledPluginDir {
  id: string;
  version: string;
  dir: string;
  active: boolean;
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = b.split(/[.-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i];
    const vb = pb[i];
    if (va === vb) continue;
    if (typeof va === "number" && typeof vb === "number") return va - vb;
    return String(va ?? "").localeCompare(String(vb ?? ""));
  }
  return 0;
}

export function readActiveVersions(panelHome: string): Record<string, string> {
  const activePath = path.join(pluginDirs(panelHome).pluginsRoot, "active.json");
  if (!fs.existsSync(activePath)) {
    return {};
  }
  try {
    const raw = JSON.parse(fs.readFileSync(activePath, "utf8")) as Record<string, unknown>;
    const source = raw.active && typeof raw.active === "object" ? raw.active : raw;
    const out: Record<string, string> = {};
    for (const [id, version] of Object.entries(source)) {
      if (typeof version === "string") out[id] = version;
    }
    return out;
  } catch {
    return {};
  }
}

export function writeActiveVersions(panelHome: string, active: Record<string, string>): void {
  const { pluginsRoot } = pluginDirs(panelHome);
  fs.mkdirSync(pluginsRoot, { recursive: true });
  const activePath = path.join(pluginsRoot, "active.json");
  const tmp = `${activePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ active }, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, activePath);
}

/** Find installed plugin directories: `<pluginsRoot>/<id>/<version>/` and `<pluginsRoot>/<id>/`. */
export function listInstalledPluginDirs(panelHome: string): InstalledPluginDir[] {
  const { pluginsRoot } = pluginDirs(panelHome);
  if (!fs.existsSync(pluginsRoot)) {
    return [];
  }
  const active = readActiveVersions(panelHome);
  const result: InstalledPluginDir[] = [];
  for (const idEntry of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!idEntry.isDirectory() || idEntry.name === "." || idEntry.name === "..") continue;
    const idDir = path.join(pluginsRoot, idEntry.name);
    const childDirs = fs.readdirSync(idDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    if (childDirs.length > 0) {
      const versions = childDirs
        .map((e) => e.name)
        .sort((a, b) => compareVersions(a, b));
      const chosen = active[idEntry.name] && versions.includes(active[idEntry.name])
        ? active[idEntry.name]
        : versions[versions.length - 1];
      for (const version of versions) {
        result.push({
          id: idEntry.name,
          version,
          dir: path.join(idDir, version),
          active: version === chosen
        });
      }
    } else if (fs.existsSync(path.join(idDir, "manifest.json")) || fs.existsSync(path.join(idDir, "plugin.cjs")) || fs.existsSync(path.join(idDir, "plugin.mjs")) || fs.existsSync(path.join(idDir, "index.js"))) {
      result.push({ id: idEntry.name, version: "0.0.0", dir: idDir, active: true });
    }
  }
  return result;
}

export async function copyPluginDirectory(sourceDir: string, targetDir: string): Promise<void> {
  await fsp.mkdir(path.dirname(targetDir), { recursive: true });
  await fsp.rm(targetDir, { recursive: true, force: true });
  await fsp.cp(sourceDir, targetDir, { recursive: true });
}

export async function removePluginVersion(panelHome: string, id: string, version?: string): Promise<void> {
  const { pluginsRoot } = pluginDirs(panelHome);
  const target = version ? path.join(pluginsRoot, id, version) : path.join(pluginsRoot, id);
  await fsp.rm(target, { recursive: true, force: true });
}

export function setActivePluginVersion(panelHome: string, id: string, version: string): void {
  const active = readActiveVersions(panelHome);
  active[id] = version;
  writeActiveVersions(panelHome, active);
}

export function removeActivePluginVersion(panelHome: string, id: string): void {
  const active = readActiveVersions(panelHome);
  delete active[id];
  writeActiveVersions(panelHome, active);
}
