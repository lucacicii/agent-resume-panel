import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const DEFAULT_FLUSH_MS = 10;
const MAX_BATCH_CHARS = 65_536;

/** Coalesces high-frequency PTY output chunks before crossing VS Code IPC boundaries. */
export class OutputBatcher {
  private chunks: string[] = [];
  private bufferedChars = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private readonly onFlush: (batch: string) => void,
    private readonly flushMs = DEFAULT_FLUSH_MS
  ) {}

  push(chunk: string): void {
    if (this.disposed || !chunk) {
      return;
    }
    this.chunks.push(chunk);
    this.bufferedChars += chunk.length;
    if (this.bufferedChars >= MAX_BATCH_CHARS) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.flush();
      }, this.flushMs);
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.disposed || this.chunks.length === 0) {
      return;
    }
    const merged = this.chunks.length === 1 ? this.chunks[0] : this.chunks.join("");
    this.chunks = [];
    this.bufferedChars = 0;
    this.onFlush(merged);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.chunks = [];
    this.bufferedChars = 0;
  }
}

const DECSET_2004_PATTERN = /\x1b\[\?([0-9;]+)([hl])|\x1bc|\x1b\[!p/g;
const DECSET_TAIL_LEN = 32;

/** Tracks DECSET 2004 (bracketed paste mode) across streaming PTY output chunks. */
export class BracketedPasteTracker {
  private _enabled = false;
  private tail = "";

  get enabled(): boolean {
    return this._enabled;
  }

  feed(chunk: string): void {
    if (!chunk) {
      return;
    }
    const scan = this.tail ? `${this.tail}${chunk}` : chunk;
    DECSET_2004_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = DECSET_2004_PATTERN.exec(scan)) !== null) {
      if (match[1]) {
        if (match[1].split(";").includes("2004")) {
          this._enabled = match[2] === "h";
        }
      } else {
        this._enabled = false;
      }
    }
    this.tail = scan.length > DECSET_TAIL_LEN ? scan.slice(-DECSET_TAIL_LEN) : scan;
  }

  reset(): void {
    this._enabled = false;
    this.tail = "";
  }
}

export function formatTerminalPaste(text: string, bracketedPasteEnabled: boolean): string {
  return bracketedPasteEnabled ? `\x1b[200~${text}\x1b[201~` : text;
}

export function formatLocalAutoExitCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
  shellPath = process.env.SHELL ?? ""
): string {
  const trimmed = command.trim();
  if (!trimmed) {
    return "";
  }
  if (platform === "win32") {
    const base = path.win32.basename(shellPath || process.env.COMSPEC || "powershell.exe").toLowerCase();
    return base === "cmd.exe" || base === "cmd" ? `${trimmed} & exit` : `${trimmed}; exit`;
  }
  const base = path.basename(shellPath).toLowerCase();
  if (base === "fish") {
    return `${trimmed}; exit`;
  }
  return `trap 'exit 130' INT; ${trimmed}; exit`;
}

export interface KittyMediaRewriteState {
  remainder: string;
}

const KITTY_APC_PREFIX = "\x1b_G";
const KITTY_MAX_REMAINDER_CHARS = 512 * 1024;
const KITTY_MAX_FILE_BYTES = 16 * 1024 * 1024;
const KITTY_CHUNK_BASE64_LEN = 4096;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SENSITIVE_PATH_SEGMENT = /(?:^|[/\\])(\.ssh|\.gnupg|\.aws|\.kube|\.env(?:\.[^/\\]+)?)(?:$|[/\\])/i;
const SENSITIVE_SYSTEM_PREFIXES = ["/etc/", "/private/etc/", "/proc/", "/sys/"];

function isPathInsideDir(targetPath: string, dirPath: string): boolean {
  const resolvedDir = path.resolve(dirPath);
  const prefix = resolvedDir.endsWith(path.sep) ? resolvedDir : `${resolvedDir}${path.sep}`;
  return path.resolve(targetPath).startsWith(prefix);
}

function isSafeKittyMediaPath(filePath: string): boolean {
  const resolved = path.resolve(filePath);
  if (SENSITIVE_PATH_SEGMENT.test(resolved)) {
    return false;
  }
  const lower = resolved.toLowerCase();
  if (SENSITIVE_SYSTEM_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return false;
  }
  return true;
}

function findKittyTerminator(input: string, from: number): { end: number; length: number } | undefined {
  for (let i = from; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 0x07) {
      return { end: i, length: 1 };
    }
    if (code === 0x1b && i + 1 < input.length && input.charCodeAt(i + 1) === 0x5c) {
      return { end: i, length: 2 };
    }
  }
  return undefined;
}

async function rewriteSingleKittyFileSequence(
  controlRaw: string,
  payloadRaw: string
): Promise<string | undefined> {
  const entries = controlRaw.split(",").filter(Boolean);
  let transmission: string | undefined;
  let format: string | undefined;
  let offset = 0;
  let sizeLimit: number | undefined;
  const kept: string[] = [];

  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq === -1) {
      kept.push(entry);
      continue;
    }
    const key = entry.slice(0, eq);
    const val = entry.slice(eq + 1);
    if (key === "t") {
      transmission = val;
      continue;
    }
    if (key === "f") {
      format = val;
      kept.push(entry);
      continue;
    }
    if (key === "o") {
      const parsed = Number.parseInt(val, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        offset = parsed;
      }
      continue;
    }
    if (key === "S") {
      const parsed = Number.parseInt(val, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        sizeLimit = parsed;
      }
      continue;
    }
    if (key === "m") {
      if (val === "1") {
        // Multi-chunk incoming file path continuation is not reassembled; pass through untouched.
        return undefined;
      }
      continue;
    }
    kept.push(entry);
  }

  if (transmission !== "f" && transmission !== "t") {
    return undefined;
  }

  const filePath = Buffer.from(payloadRaw.trim(), "base64").toString("utf8").trim();
  if (!filePath || !path.isAbsolute(filePath) || !isSafeKittyMediaPath(filePath)) {
    return undefined;
  }

  let realFilePath: string;
  let realTmpDir: string;
  try {
    realFilePath = await fs.promises.realpath(filePath);
    realTmpDir = await fs.promises.realpath(os.tmpdir());
  } catch {
    return undefined;
  }

  if (!isSafeKittyMediaPath(realFilePath)) {
    return undefined;
  }

  const apparentInTmpDir =
    isPathInsideDir(filePath, os.tmpdir()) || isPathInsideDir(filePath, realTmpDir);
  const realInTmpDir = isPathInsideDir(realFilePath, realTmpDir);
  // Reject symlinks placed inside tmpdir that escape outside tmpdir.
  if (apparentInTmpDir && !realInTmpDir) {
    return undefined;
  }

  // For non-PNG raw pixel transfers (`f=24`/`f=32`), only allow real files inside os.tmpdir().
  if (format !== "100" && !realInTmpDir) {
    return undefined;
  }

  let rawBytes: Buffer;
  try {
    const stat = await fs.promises.stat(realFilePath);
    if (!stat.isFile() || stat.size > KITTY_MAX_FILE_BYTES) {
      return undefined;
    }
    rawBytes = await fs.promises.readFile(realFilePath);
  } catch {
    return undefined;
  }

  const sliced =
    offset > 0 || sizeLimit !== undefined
      ? rawBytes.subarray(offset, sizeLimit !== undefined ? offset + sizeLimit : undefined)
      : rawBytes;

  // Verify PNG magic bytes when `f=100` (PNG) is declared outside tmpdir so arbitrary text/secrets cannot be exfiltrated.
  if (format === "100" && !realInTmpDir) {
    if (sliced.length < PNG_MAGIC.length || !sliced.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
      return undefined;
    }
  }

  if (transmission === "t") {
    if (realInTmpDir && path.basename(realFilePath).includes("tty-graphics-protocol")) {
      try {
        const lstat = await fs.promises.lstat(filePath);
        if (lstat.isFile() && !lstat.isSymbolicLink()) {
          await fs.promises.unlink(filePath);
        }
      } catch {
        // Ignore temp file cleanup failures
      }
    }
  }
  const b64 = sliced.toString("base64");
  const baseControl = [...kept, "t=d"].join(",");

  if (b64.length <= KITTY_CHUNK_BASE64_LEN) {
    return `${KITTY_APC_PREFIX}${baseControl};${b64}\x1b\\`;
  }

  const parts: string[] = [];
  for (let pos = 0; pos < b64.length; pos += KITTY_CHUNK_BASE64_LEN) {
    const slice = b64.slice(pos, pos + KITTY_CHUNK_BASE64_LEN);
    const more = pos + KITTY_CHUNK_BASE64_LEN < b64.length ? 1 : 0;
    const header = pos === 0 ? `${baseControl},m=${more}` : `m=${more}`;
    parts.push(`${KITTY_APC_PREFIX}${header};${slice}\x1b\\`);
  }
  return parts.join("");
}

/**
 * Asynchronously rewrites Kitty graphics file-based sequences (`t=f` / `t=t`) into direct
 * base64 (`t=d`) chunks so a sandboxed Webview can display local images without blocking
 * the Extension Host main thread.
 */
export async function rewriteKittyFileMediaToDirect(
  chunk: string,
  state: KittyMediaRewriteState
): Promise<string> {
  const combined = state.remainder ? `${state.remainder}${chunk}` : chunk;
  state.remainder = "";

  if (!combined.includes(KITTY_APC_PREFIX)) {
    if (combined.endsWith("\x1b_")) {
      state.remainder = "\x1b_";
      return combined.slice(0, -2);
    }
    if (combined.endsWith("\x1b")) {
      state.remainder = "\x1b";
      return combined.slice(0, -1);
    }
    return combined;
  }

  let out = "";
  let cursor = 0;
  while (cursor < combined.length) {
    const start = combined.indexOf(KITTY_APC_PREFIX, cursor);
    if (start === -1) {
      const tail = combined.slice(cursor);
      if (tail.endsWith("\x1b_")) {
        state.remainder = "\x1b_";
        out += tail.slice(0, -2);
      } else if (tail.endsWith("\x1b")) {
        state.remainder = "\x1b";
        out += tail.slice(0, -1);
      } else {
        out += tail;
      }
      break;
    }

    if (start > cursor) {
      out += combined.slice(cursor, start);
    }

    const bodyStart = start + KITTY_APC_PREFIX.length;
    const term = findKittyTerminator(combined, bodyStart);
    if (!term) {
      const pending = combined.slice(start);
      if (pending.length <= KITTY_MAX_REMAINDER_CHARS) {
        state.remainder = pending;
      } else {
        out += pending;
      }
      break;
    }

    const body = combined.slice(bodyStart, term.end);
    const semi = body.indexOf(";");
    const rewritten =
      semi >= 0
        ? await rewriteSingleKittyFileSequence(body.slice(0, semi), body.slice(semi + 1))
        : undefined;
    out += rewritten ?? combined.slice(start, term.end + term.length);
    cursor = term.end + term.length;
  }

  return out;
}

export const HERDR_EXIT_CHECK_TIMEOUT_MS = 1000;

export interface HerdrTerminalStateSnapshot {
  state?: string;
}

export function isHerdrTerminalEnded(term: HerdrTerminalStateSnapshot | undefined): boolean {
  return Boolean(term && term.state !== "live");
}

const HC_TERMINAL_NOT_FOUND_PATTERN =
  /^hc rpc error \([^)]+\):.*\b(no terminal|not found|unknown terminal|no such terminal)\b/i;

export function isHcTerminalNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return HC_TERMINAL_NOT_FOUND_PATTERN.test(msg);
}

async function confirmHerdrTerminalEnded(options: {
  daemonAvailable: boolean;
  lookupTerminal: () => Promise<HerdrTerminalStateSnapshot | undefined>;
}): Promise<boolean> {
  if (!options.daemonAvailable) {
    return false;
  }
  try {
    const term = await options.lookupTerminal();
    if (!term) {
      return true;
    }
    return isHerdrTerminalEnded(term);
  } catch (err) {
    return isHcTerminalNotFoundError(err);
  }
}

export async function resolveHerdrRemoteCloseAction(options: {
  reason: string;
  wasLive: boolean;
  daemonAvailable: boolean;
  lookupTerminal: () => Promise<HerdrTerminalStateSnapshot | undefined>;
}): Promise<"close" | "detach"> {
  if (options.reason !== "remote_close" || !options.wasLive || !options.daemonAvailable) {
    return "detach";
  }
  return (await confirmHerdrTerminalEnded(options)) ? "close" : "detach";
}

export type HerdrSnapshotCloseDecision = "keep" | "close" | "verify";

export function classifyHerdrTabSnapshot(options: {
  seenLive: boolean;
  daemonAvailable: boolean;
  terminal: HerdrTerminalStateSnapshot | undefined;
}): HerdrSnapshotCloseDecision {
  if (!options.daemonAvailable || !options.seenLive) {
    return "keep";
  }
  if (!options.terminal) {
    return "verify";
  }
  return isHerdrTerminalEnded(options.terminal) ? "close" : "keep";
}

export async function resolveHerdrMissingSnapshotClose(options: {
  seenLive: boolean;
  daemonAvailable: boolean;
  lookupTerminal: () => Promise<HerdrTerminalStateSnapshot | undefined>;
}): Promise<boolean> {
  if (!options.seenLive || !options.daemonAvailable) {
    return false;
  }
  return confirmHerdrTerminalEnded(options);
}
