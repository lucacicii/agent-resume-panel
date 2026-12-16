import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  buildCleanLocalPtyEnv,
  type LocalPtyExitInfo,
  type LocalPtyProcess,
  type SpawnLocalPtyOptions,
  spawnPythonPty
} from "./pythonPtyBridge";

export type { LocalPtyExitInfo, LocalPtyProcess, SpawnLocalPtyOptions };

interface NodePtyInstance {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): vscode.Disposable;
  onExit(listener: (e: { exitCode: number; signal?: number }) => void): vscode.Disposable;
}

interface NodePtyModule {
  spawn(
    file: string,
    args: string[] | string,
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string | undefined>;
    }
  ): NodePtyInstance;
}

let cachedHostNodePty: NodePtyModule | null | undefined;

function loadHostNodePty(): NodePtyModule | undefined {
  if (cachedHostNodePty !== undefined) {
    return cachedHostNodePty ?? undefined;
  }

  const appRoot = vscode.env.appRoot;
  if (!appRoot) {
    cachedHostNodePty = null;
    return undefined;
  }

  const candidates = [
    path.join(appRoot, "node_modules.asar.unpacked", "node-pty"),
    path.join(appRoot, "node_modules", "node-pty")
  ];

  for (const dir of candidates) {
    const pkgJson = path.join(dir, "package.json");
    if (!fs.existsSync(pkgJson)) {
      continue;
    }
    try {
      const loader = createRequire(pkgJson);
      const mod = loader(".") as Partial<NodePtyModule>;
      if (typeof mod?.spawn === "function") {
        cachedHostNodePty = mod as NodePtyModule;
        return cachedHostNodePty;
      }
    } catch {
      // Try next candidate
    }
  }

  cachedHostNodePty = null;
  return undefined;
}

function resolveDefaultShell(): { shell: string; args: string[] } {
  if (process.platform === "win32") {
    const shell = process.env.COMSPEC?.trim() || "powershell.exe";
    return { shell, args: [] };
  }
  const envShell = process.env.SHELL?.trim();
  const shell = envShell && fs.existsSync(envShell) ? envShell : "/bin/sh";
  const base = path.basename(shell);
  const args = base === "zsh" || base === "bash" || base === "fish" ? ["-l"] : [];
  return { shell, args };
}

function spawnWithHostNodePty(options: SpawnLocalPtyOptions): LocalPtyProcess | undefined {
  const nodePty = loadHostNodePty();
  if (!nodePty) {
    return undefined;
  }

  const defaults = resolveDefaultShell();
  const shell = options.shell?.trim() || defaults.shell;
  const args = options.args ?? defaults.args;
  const cols = Math.max(1, Math.floor(options.cols || 120));
  const rows = Math.max(1, Math.floor(options.rows || 36));
  const cwd = options.cwd && fs.existsSync(options.cwd) ? options.cwd : os.homedir();

  try {
    const ptyProc = nodePty.spawn(shell, args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env: buildCleanLocalPtyEnv(options.env)
    });

    const disposables: vscode.Disposable[] = [];
    let killed = false;

    return {
      backend: "node-pty",
      write(data: string) {
        if (!killed && data) {
          ptyProc.write(data);
        }
      },
      resize(nextCols: number, nextRows: number) {
        if (!killed) {
          ptyProc.resize(Math.max(1, Math.floor(nextCols)), Math.max(1, Math.floor(nextRows)));
        }
      },
      onData(listener) {
        disposables.push(ptyProc.onData(listener));
      },
      onExit(listener) {
        disposables.push(
          ptyProc.onExit((e) => {
            killed = true;
            listener(e);
          })
        );
      },
      kill() {
        if (killed) {
          return;
        }
        killed = true;
        for (const d of disposables) {
          d.dispose();
        }
        disposables.length = 0;
        try {
          ptyProc.kill();
        } catch {
          // Ignore kill errors on already-exited processes
        }
      }
    };
  } catch {
    return undefined;
  }
}

/**
 * Spawns an interactive local PTY without bundling native addons in the VSIX:
 * 1) Reuses the host VS Code/VSCodium bundled `node-pty` (matches Electron ABI on all OSes).
 * 2) Falls back to a lightweight Python 3 stdlib `pty` helper on macOS/Linux.
 */
export function spawnLocalPty(options: SpawnLocalPtyOptions): LocalPtyProcess | undefined {
  return spawnWithHostNodePty(options) ?? spawnPythonPty(options);
}
