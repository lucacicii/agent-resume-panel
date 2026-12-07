import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { getHcTerminalId } from "../hcLabels.js";

const execFileAsync = promisify(execFile);
const OUTPUT_BUFFER_LIMIT = 256 * 1024;

export interface AcpTerminalHandler {
  createTerminal(params: {
    command: string;
    args?: string[];
    cwd?: string | null;
    env?: Array<{ name: string; value: string }>;
  }): Promise<{ terminalId: string }>;
  terminalOutput(params: { terminalId: string }): Promise<{ output: string; truncated: boolean }>;
  releaseTerminal(params: { terminalId: string }): Promise<Record<string, never>>;
  waitForTerminalExit(params: { terminalId: string }): Promise<{ exitCode: number }>;
  killTerminal(params: { terminalId: string }): Promise<Record<string, never>>;
  dispose(): void;
}

interface HcEntry {
  kind: "hc";
  address: string;
}

interface LocalEntry {
  kind: "local";
  child: ChildProcess;
  output: string;
  truncated: boolean;
  exitPromise: Promise<number>;
}

type TerminalEntry = HcEntry | LocalEntry;

/**
 * Wrap argv with `env KEY=VAL ... -- <cmd> <args...>` when passing custom env
 * vars through `hc run` (which does not inherit caller env overrides into the daemon).
 */
export function buildHcCommandArgv(
  command: string,
  args: string[],
  extraEnv: Record<string, string>
): string[] {
  const entries = Object.entries(extraEnv).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
  if (!entries.length || process.platform === "win32") {
    return [command, ...args];
  }
  return ["env", ...entries.map(([k, v]) => `${k}=${v}`), command, ...args];
}

/**
 * ACP `terminal/*` handler that delegates to `hc` child terminals when running inside
 * herdr-core (`$HC_TERMINAL_ID`), and falls back to local `child_process.spawn` otherwise.
 */
export function createHcBackedTerminalHandler(
  defaultCwd?: string,
  options?: { useHc?: boolean }
): AcpTerminalHandler {
  const entries = new Map<string, TerminalEntry>();
  const useHc = options?.useHc === false ? false : Boolean(getHcTerminalId());

  return {
    async createTerminal(params) {
      const terminalId = `acp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const cwd = params.cwd || defaultCwd || process.cwd();
      const extraEnv: Record<string, string> = {};
      for (const item of params.env ?? []) {
        if (item?.name) {
          extraEnv[item.name] = item.value ?? "";
        }
      }

      if (useHc) {
        try {
          const argv = buildHcCommandArgv(params.command, params.args ?? [], extraEnv);
          const hcArgs = ["run", "--bg", "--no-notify", "--json", "--cwd", cwd, "--", ...argv];
          const { stdout } = await execFileAsync("hc", hcArgs, {
            env: process.env,
            timeout: 10_000
          });
          const parsed = JSON.parse(stdout) as { address?: string; terminal?: { address?: string } };
          const address = parsed.address ?? parsed.terminal?.address;
          if (address) {
            entries.set(terminalId, { kind: "hc", address });
            return { terminalId };
          }
        } catch {
          // Fall back to direct child_process below if hc sub-terminal launch fails.
        }
      }

      const child = spawn(params.command, params.args ?? [], {
        cwd,
        env: { ...process.env, ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"]
      });

      const local: LocalEntry = {
        kind: "local",
        child,
        output: "",
        truncated: false,
        exitPromise: new Promise<number>((resolve) => {
          child.once("exit", (code, signal) => {
            if (typeof code === "number") {
              resolve(code);
            } else if (signal) {
              resolve(128);
            } else {
              resolve(1);
            }
          });
          child.once("error", () => resolve(1));
        })
      };

      const append = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        if (local.output.length + text.length > OUTPUT_BUFFER_LIMIT) {
          local.output = (local.output + text).slice(-OUTPUT_BUFFER_LIMIT);
          local.truncated = true;
        } else {
          local.output += text;
        }
      };
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      entries.set(terminalId, local);
      return { terminalId };
    },

    async terminalOutput(params) {
      const entry = entries.get(params.terminalId);
      if (!entry) {
        return { output: "", truncated: false };
      }
      if (entry.kind === "hc") {
        try {
          const { stdout } = await execFileAsync("hc", ["read", "--lines", "400", entry.address], {
            timeout: 8_000
          });
          return { output: stdout, truncated: false };
        } catch {
          return { output: "", truncated: false };
        }
      }
      return { output: entry.output, truncated: entry.truncated };
    },

    async waitForTerminalExit(params) {
      const entry = entries.get(params.terminalId);
      if (!entry) {
        return { exitCode: 1 };
      }
      if (entry.kind === "hc") {
        try {
          await execFileAsync("hc", ["wait", entry.address], { timeout: 600_000 });
          const { stdout } = await execFileAsync("hc", ["get", entry.address, "--json"], {
            timeout: 5_000
          });
          const info = JSON.parse(stdout) as {
            state?: string;
            exit_code?: number | null;
            signal?: string | number | null;
          };
          if (typeof info.exit_code === "number") {
            return { exitCode: info.exit_code };
          }
          if (info.signal != null) {
            return { exitCode: 128 };
          }
          return { exitCode: info.state === "finished" ? 1 : 124 };
        } catch {
          return { exitCode: 1 };
        }
      }
      const exitCode = await entry.exitPromise;
      return { exitCode };
    },

    /**
     * Per ACP SDK spec, `terminal/release` releases the client's handle/buffer
     * WITHOUT killing a still-running terminal process.
     */
    async releaseTerminal(params) {
      entries.delete(params.terminalId);
      return {};
    },

    async killTerminal(params) {
      const entry = entries.get(params.terminalId);
      if (!entry) {
        return {};
      }
      entries.delete(params.terminalId);
      if (entry.kind === "hc") {
        await execFileAsync("hc", ["kill", entry.address], { timeout: 5_000 }).catch(() => undefined);
      } else {
        entry.child.kill();
      }
      return {};
    },

    dispose() {
      for (const [id, entry] of entries) {
        entries.delete(id);
        if (entry.kind === "hc") {
          void execFileAsync("hc", ["kill", entry.address], { timeout: 4_000 }).catch(() => undefined);
        } else {
          entry.child.kill();
        }
      }
    }
  };
}
