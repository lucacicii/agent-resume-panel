import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HcTerminal } from "./types";

const DEFAULT_RUNNING_SESSION_SUBDIR = "terminal-sessions";

/**
 * Which agent session a live terminal is running *right now*.
 *
 * `alma.session` is a label someone wrote once; a TUI started with `/new` inside the same PTY
 * keeps the old label while running a brand new session. omp/pi write a per-TTY record naming
 * the session currently attached to that terminal, so pid → tty → session is exact.
 */
export interface RunningTtyRecord {
  /** Working directory recorded for the session. */
  cwd: string;
  sessionId: string;
  sessionFile: string;
}

export interface RunningSessionLookup {
  /** The record for the session this terminal currently runs, or undefined if unknown. */
  record(term: HcTerminal, provider: string): RunningTtyRecord | undefined;
  /** Convenience: the session id, or undefined. */
  resolve(term: HcTerminal, provider: string): string | undefined;
  /**
   * Batch-prefetch the pid → tty and tty → record caches for a whole terminal snapshot.
   *
   * One async `ps` call covers every live pid (instead of one synchronous 2s-capped
   * `execFileSync` per terminal) and record files are read async in parallel. After `warm`
   * resolves, the synchronous {@link record}/{@link resolve} reads are cache hits.
   */
  warm?(terms: readonly HcTerminal[]): Promise<void>;
}

const SESSION_FILE_RE = /^[^_]+_(.+)\.jsonl$/;

export function readRunningTtyRecord(
  agentHome: string,
  tty: string,
  subdir = DEFAULT_RUNNING_SESSION_SUBDIR
): RunningTtyRecord | undefined {
  if (!tty) {
    return undefined;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(agentHome, subdir, tty), "utf8");
  } catch {
    return undefined;
  }
  return parseRunningTtyRecord(raw);
}

function parseRunningTtyRecord(raw: string): RunningTtyRecord | undefined {
  const [cwd = "", sessionFile = ""] = raw.split("\n");
  const sessionId = SESSION_FILE_RE.exec(path.basename(sessionFile.trim()))?.[1]?.trim();
  if (!sessionId) {
    return undefined;
  }
  return { cwd: cwd.trim(), sessionId, sessionFile: sessionFile.trim() };
}

async function readRunningTtyRecordAsync(
  agentHome: string,
  tty: string,
  subdir = DEFAULT_RUNNING_SESSION_SUBDIR
): Promise<RunningTtyRecord | undefined> {
  if (!tty) {
    return undefined;
  }
  let raw: string;
  try {
    raw = await fs.promises.readFile(path.join(agentHome, subdir, tty), "utf8");
  } catch {
    return undefined;
  }
  return parseRunningTtyRecord(raw);
}

/** One async `ps -o pid=,tty=` over every live pid; returns pid → tty (with `??` dropped). */
async function ttyByPid(pids: number[]): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  if (pids.length === 0) {
    return map;
  }
  let out: string;
  try {
    out = await new Promise<string>((resolve, reject) => {
      execFile("ps", ["-o", "pid=,tty=", "-p", pids.join(",")], { encoding: "utf8", timeout: 2000 }, (err, stdout) => {
        if (err) {
          reject(err);
        } else {
          resolve(stdout);
        }
      });
    });
  } catch {
    return map;
  }
  for (const line of out.split("\n")) {
    const match = /^\s*(\d+)\s+(\S+)/.exec(line);
    if (!match) {
      continue;
    }
    const pid = Number(match[1]);
    if (match[2] !== "??" && pid > 0) {
      map.set(pid, match[2]);
    }
  }
  return map;
}

/** `ps` prints the controlling terminal of each pid (`ttys002`, `??` when there is none). */
export function ttyOfTerminal(term: HcTerminal): string | undefined {
  const pids = [...new Set([term.foreground?.pid, term.pid])].filter(
    (pid): pid is number => typeof pid === "number" && pid > 0
  );
  if (pids.length === 0) {
    return undefined;
  }
  let out: string;
  try {
    out = execFileSync("ps", ["-o", "pid=,tty=", "-p", pids.join(",")], {
      encoding: "utf8",
      timeout: 2000
    });
  } catch {
    return undefined;
  }
  for (const line of out.split("\n")) {
    const tty = /^\s*\d+\s+(\S+)/.exec(line)?.[1];
    if (tty && tty !== "??") {
      return tty;
    }
  }
  return undefined;
}

function terminalCacheKey(term: HcTerminal): string {
  return `${term.address}|${term.state}|${term.pid ?? ""}|${term.foreground?.pid ?? ""}`;
}

/**
 * Builds a resolver over provider homes. Providers without per-TTY session records
 * (claude, codex, ...) resolve to undefined, which callers read as "the label is all we know".
 *
 * Only the pid → tty hop is cached: it is the `ps` call worth avoiding. The record file itself
 * is re-read every snapshot (in {@link RunningSessionLookup.warm}, async and batched) because
 * `/new` replaces it without changing the pid or the tty, so a cached session id would freeze
 * on the first session the terminal ever ran.
 */
export function createRunningSessionLookup(
  homes: Partial<Record<string, string>>,
  ttyOf: (term: HcTerminal) => string | undefined = ttyOfTerminal,
  subdirs: Partial<Record<string, string>> = {}
): RunningSessionLookup {
  const ttyCache = new Map<string, string | undefined>();
  let recordCache = new Map<string, RunningTtyRecord | undefined>();

  const ttyFor = (term: HcTerminal): string | undefined => {
    const key = terminalCacheKey(term);
    if (ttyCache.has(key)) {
      return ttyCache.get(key);
    }
    const tty = term.state === "live" ? ttyOf(term) : undefined;
    ttyCache.set(key, tty);
    return tty;
  };

  const record = (term: HcTerminal, provider: string): RunningTtyRecord | undefined => {
    const home = homes[provider];
    if (!home) {
      return undefined;
    }
    const tty = ttyFor(term);
    if (!tty) {
      return undefined;
    }
    const cacheKey = `${provider}\u0000${tty}`;
    if (recordCache.has(cacheKey)) {
      return recordCache.get(cacheKey);
    }
    const value = readRunningTtyRecord(home, tty, subdirs[provider] ?? DEFAULT_RUNNING_SESSION_SUBDIR);
    recordCache.set(cacheKey, value);
    return value;
  };

  const warm = async (terms: readonly HcTerminal[]): Promise<void> => {
    const live = terms.filter((term) => term.state === "live");
    const warmedTerms: Array<{ term: HcTerminal; tty: string | undefined }> = [];
    if (ttyOf === ttyOfTerminal) {
      const pidSet = new Set<number>();
      for (const term of live) {
        if (typeof term.foreground?.pid === "number" && term.foreground.pid > 0) {
          pidSet.add(term.foreground.pid);
        }
        if (typeof term.pid === "number" && term.pid > 0) {
          pidSet.add(term.pid);
        }
      }
      const pidTty = await ttyByPid([...pidSet]);
      for (const term of live) {
        const key = terminalCacheKey(term);
        const tty =
          (term.foreground?.pid !== undefined ? pidTty.get(term.foreground.pid) : undefined) ??
          (term.pid !== undefined ? pidTty.get(term.pid) : undefined);
        ttyCache.set(key, tty);
        warmedTerms.push({ term, tty });
      }
    } else {
      for (const term of live) {
        const tty = ttyFor(term);
        warmedTerms.push({ term, tty });
      }
    }
    const nextRecordCache = new Map<string, RunningTtyRecord | undefined>();
    const seenKeys = new Set<string>();
    await Promise.all(
      warmedTerms.flatMap(({ tty }) => {
        if (!tty) {
          return [];
        }
        return Object.entries(homes).flatMap(([provider, home]) => {
          if (!home) {
            return [];
          }
          const cacheKey = `${provider}\u0000${tty}`;
          if (seenKeys.has(cacheKey)) {
            return [];
          }
          seenKeys.add(cacheKey);
          return [
            readRunningTtyRecordAsync(
              home,
              tty,
              subdirs[provider] ?? DEFAULT_RUNNING_SESSION_SUBDIR
            ).then((value) => nextRecordCache.set(cacheKey, value))
          ];
        });
      })
    );
    recordCache = nextRecordCache;
  };

  return {
    record,
    resolve: (term, provider) => record(term, provider)?.sessionId,
    warm
  };
}

