import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { defaultHerdrSocketPath } from "./hcClient";

const execFileAsync = promisify(execFile);

export interface HcServerProbeClient {
  getSocketPath(): string;
  serverStatus(timeoutMs?: number): Promise<unknown>;
}

export interface FindHcOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  extraCandidates?: string[];
}

export interface EnsureHcDaemonResult {
  running: boolean;
  started: boolean;
  hcInstalled: boolean;
  hcPath?: string;
  error?: string;
}

export interface EnsureHcDaemonOptions extends FindHcOptions {
  defaultSocketPath?: string;
  probeTimeoutMs?: number;
  startTimeoutMs?: number;
  verifyTimeoutMs?: number;
  startFn?: (hcPath: string) => Promise<void>;
}

const inFlightStarts = new Map<string, Promise<EnsureHcDaemonResult>>();

function isExecutableFile(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export function withLocalBinPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): NodeJS.ProcessEnv {
  const localBin = path.join(homeDir, ".local", "bin");
  const current = env.PATH ?? "";
  const sep = path.delimiter;
  const parts = current ? current.split(sep) : [];
  if (!parts.includes(localBin)) {
    return { ...env, PATH: current ? `${localBin}${sep}${current}` : localBin };
  }
  return env;
}

export function findHcBinary(options: FindHcOptions = {}): string | undefined {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const binaryName = platform === "win32" ? "hc.exe" : "hc";

  const explicit = env.HC_BIN?.trim();
  if (explicit) {
    return isExecutableFile(explicit, platform) ? explicit : undefined;
  }

  const pathEnv = env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, binaryName);
    if (isExecutableFile(candidate, platform)) {
      return candidate;
    }
  }

  const fallbacks = options.extraCandidates ?? [
    path.join(home, ".local", "bin", binaryName),
    path.join(home, "bin", binaryName),
    ...(platform === "win32" ? [] : ["/opt/homebrew/bin/hc", "/usr/local/bin/hc"])
  ];

  for (const candidate of fallbacks) {
    if (candidate && isExecutableFile(candidate, platform)) {
      return candidate;
    }
  }

  return undefined;
}

export async function startHerdrDaemon(
  hcPath: string,
  options: { env?: NodeJS.ProcessEnv; homeDir?: string; timeoutMs?: number } = {}
): Promise<void> {
  await execFileAsync(hcPath, ["server", "start"], {
    timeout: options.timeoutMs ?? 10_000,
    env: withLocalBinPath(options.env ?? process.env, options.homeDir ?? os.homedir())
  });
}

export function buildInstallHerdrCoreCommand(platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return "irm https://releases.herdr.dev/core/install.ps1 | iex; hc server start";
  }
  return "curl -fsSL https://releases.herdr.dev/core/install.sh | sh && hc server start";
}

async function runEnsureHerdrDaemon(
  client: HcServerProbeClient,
  options: EnsureHcDaemonOptions
): Promise<EnsureHcDaemonResult> {
  const hcPath = findHcBinary(options);
  const probeTimeout = options.probeTimeoutMs ?? 1200;

  try {
    await client.serverStatus(probeTimeout);
    return {
      running: true,
      started: false,
      hcInstalled: Boolean(hcPath),
      hcPath
    };
  } catch (probeErr) {
    const expectedDefault = options.defaultSocketPath ?? defaultHerdrSocketPath();
    if (client.getSocketPath() !== expectedDefault) {
      return {
        running: false,
        started: false,
        hcInstalled: Boolean(hcPath),
        hcPath,
        error: probeErr instanceof Error ? probeErr.message : String(probeErr)
      };
    }

    if (!hcPath) {
      return {
        running: false,
        started: false,
        hcInstalled: false
      };
    }

    try {
      const startFn =
        options.startFn ??
        ((bin) =>
          startHerdrDaemon(bin, {
            env: options.env,
            homeDir: options.homeDir,
            timeoutMs: options.startTimeoutMs
          }));
      await startFn(hcPath);
      await client.serverStatus(options.verifyTimeoutMs ?? 2000);
      return {
        running: true,
        started: true,
        hcInstalled: true,
        hcPath
      };
    } catch (startErr) {
      return {
        running: false,
        started: false,
        hcInstalled: true,
        hcPath,
        error: startErr instanceof Error ? startErr.message : String(startErr)
      };
    }
  }
}

export async function ensureHerdrDaemonRunning(
  client: HcServerProbeClient,
  options: EnsureHcDaemonOptions = {}
): Promise<EnsureHcDaemonResult> {
  const socketKey = client.getSocketPath();
  const existing = inFlightStarts.get(socketKey);
  if (existing) {
    return existing;
  }

  const promise = runEnsureHerdrDaemon(client, options).finally(() => {
    if (inFlightStarts.get(socketKey) === promise) {
      inFlightStarts.delete(socketKey);
    }
  });
  inFlightStarts.set(socketKey, promise);
  return promise;
}
