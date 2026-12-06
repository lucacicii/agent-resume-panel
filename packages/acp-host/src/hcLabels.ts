import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function getHcTerminalId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const id = env.HC_TERMINAL_ID?.trim();
  return id || undefined;
}

/**
 * Best-effort label update on the current `hc` terminal (`$HC_TERMINAL_ID`).
 * No-ops silently when not running inside `herdr-core`.
 */
export async function setCurrentHcLabels(
  labels: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  const terminalId = getHcTerminalId(env);
  if (!terminalId) {
    return false;
  }
  const pairs = Object.entries(labels)
    .filter(([k]) => Boolean(k.trim()))
    .map(([k, v]) => `${k}=${v}`);
  if (!pairs.length) {
    return false;
  }
  try {
    await execFileAsync("hc", ["label", terminalId, ...pairs], {
      env,
      timeout: 4_000
    });
    return true;
  } catch {
    return false;
  }
}
