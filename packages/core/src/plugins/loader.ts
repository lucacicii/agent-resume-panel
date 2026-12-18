import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { compileDeclarativeRuntime, mergePluginHooks } from "./compiler";
import { validateAgentPluginManifest } from "./manifest";
import type {
  AgentPluginContext,
  AgentPluginHooks,
  AgentPluginManifest,
  AgentPluginModule
} from "../providers/types";

const dynamicImport = new Function("specifier", "return import(specifier)") as (
  specifier: string
) => Promise<Record<string, unknown>>;

export interface LoadedAgentPluginModule {
  manifest: AgentPluginManifest;
  hooks: AgentPluginHooks;
  dir: string;
  entryPath: string;
  contentHash: string;
}

export interface LoadAgentPluginOptions {
  panelHome: string;
  host: AgentPluginContext["host"];
  log?: (message: string) => void;
  entry?: string;
}

function isWithinDir(dir: string, candidate: string): boolean {
  const rel = path.relative(dir, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function listFilesSorted(dir: string): string[] {
  const files: string[] = [];
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) files.push(path.relative(dir, full));
    }
  };
  visit(dir);
  return files.sort();
}

/** Deterministic hash over all plugin files (entry, manifest sidecar, assets). */
export function hashPluginDirectory(dir: string): string {
  const hash = crypto.createHash("sha256");
  for (const rel of listFilesSorted(dir)) {
    hash.update(rel);
    hash.update("\0");
    hash.update(fs.readFileSync(path.join(dir, rel)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

function readPackageEntry(dir: string): string | undefined {
  const pkgPath = path.join(dir, "package.json");
  if (!fs.existsSync(pkgPath)) return undefined;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
    const ar = pkg.agentResume;
    if (ar && typeof ar === "object" && typeof (ar as Record<string, unknown>).main === "string") {
      return (ar as Record<string, unknown>).main as string;
    }
    if (typeof pkg.main === "string") return pkg.main;
  } catch {
    // ignore invalid package.json
  }
  return undefined;
}

export function resolvePluginEntryPath(dir: string, explicit?: string): string | undefined {
  const resolvedDir = path.resolve(dir);
  if (explicit) {
    const candidate = path.resolve(resolvedDir, explicit);
    if (!isWithinDir(resolvedDir, candidate)) {
      throw new Error(`Plugin entry "${explicit}" escapes plugin directory ${dir}.`);
    }
    if (!fs.existsSync(candidate)) {
      throw new Error(`Plugin entry "${explicit}" does not exist in ${dir}.`);
    }
    return candidate;
  }
  const packageEntry = readPackageEntry(dir);
  const candidates = [
    ...(packageEntry ? [packageEntry] : []),
    "plugin.mjs",
    "plugin.cjs",
    "plugin.js",
    "index.mjs",
    "index.cjs",
    "index.js",
    "plugin.ts",
    "index.ts"
  ];
  for (const rel of candidates) {
    const candidate = path.resolve(resolvedDir, rel);
    if (!isWithinDir(resolvedDir, candidate)) continue;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return undefined;
}

function moduleShape(imported: Record<string, unknown>): {
  manifest: unknown;
  hooks?: AgentPluginHooks;
  create?: AgentPluginModule["create"];
} {
  const def = imported.default;
  if (def && typeof def === "object" && !Array.isArray(def)) {
    const record = def as Record<string, unknown>;
    if ("manifest" in record) {
      return {
        manifest: record.manifest,
        hooks: record.hooks as AgentPluginHooks | undefined,
        create: record.create as AgentPluginModule["create"] | undefined
      };
    }
  }
  return {
    manifest: imported.manifest,
    hooks: imported.hooks as AgentPluginHooks | undefined,
    create: imported.create as AgentPluginModule["create"] | undefined
  };
}

export async function loadAgentPluginFromDirectory(
  dir: string,
  options: LoadAgentPluginOptions
): Promise<LoadedAgentPluginModule> {
  const resolvedDir = path.resolve(dir);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    throw new Error(`Plugin directory does not exist: ${resolvedDir}`);
  }
  const entryPath = resolvePluginEntryPath(resolvedDir, options.entry);
  if (!entryPath) {
    throw new Error(
      `No plugin code entry found in ${resolvedDir} (expected package.json main, plugin.mjs/.cjs/.js, or index.mjs/.cjs/.js).`
    );
  }
  if (entryPath.endsWith(".json")) {
    throw new Error(`Plugin code entry "${entryPath}" must be JavaScript, not JSON.`);
  }
  if (entryPath.endsWith(".ts")) {
    throw new Error(`TypeScript plugin entry "${entryPath}" must be compiled to JavaScript before loading.`);
  }
  const sidecarPath = path.join(resolvedDir, "manifest.json");
  if (!fs.existsSync(sidecarPath)) {
    throw new Error(`External code plugin ${resolvedDir} requires a manifest.json sidecar for inspection/approval.`);
  }
  const sidecarManifest = validateAgentPluginManifest(
    JSON.parse(fs.readFileSync(sidecarPath, "utf8")),
    sidecarPath
  );
  const fileUrl = `${pathToFileURL(entryPath).href}?t=${Math.floor(fs.statSync(entryPath).mtimeMs)}`;
  let imported: Record<string, unknown>;
  try {
    imported = await dynamicImport(fileUrl);
  } catch (error) {
    throw new Error(
      `Failed to import plugin ${entryPath}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const shape = moduleShape(imported);
  const manifest = validateAgentPluginManifest(shape.manifest, entryPath);
  if (JSON.stringify(manifest) !== JSON.stringify(sidecarManifest)) {
    throw new Error(`Plugin ${entryPath} manifest differs from approved manifest.json sidecar.`);
  }
  const ctx: AgentPluginContext = {
    pluginDir: resolvedDir,
    panelHome: options.panelHome,
    host: options.host,
    apiVersion: 1,
    log: options.log
  };
  let hooks: AgentPluginHooks;
  if (shape.create) {
    const created = await shape.create(ctx);
    hooks = mergePluginHooks(compileDeclarativeRuntime(manifest, shape.hooks), created ?? {});
  } else {
    hooks = compileDeclarativeRuntime(manifest, shape.hooks ?? {});
  }
  return {
    manifest,
    hooks,
    dir: resolvedDir,
    entryPath,
    contentHash: hashPluginDirectory(resolvedDir)
  };
}
