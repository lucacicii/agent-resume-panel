import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import { TextDecoder } from "node:util";

export interface LocalPtyExitInfo {
  exitCode: number;
  signal?: number;
  spawnError?: string;
}

export interface LocalPtyProcess {
  readonly backend: "node-pty" | "python3";
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(listener: (data: string) => void): void;
  onExit(listener: (info: LocalPtyExitInfo) => void): void;
  kill(): void;
}

const EXTENSION_HOST_ENV_BLACKLIST = new Set([
  "ELECTRON_RUN_AS_NODE",
  "ELECTRON_NO_ATTACH_CONSOLE",
  "ELECTRON_ENABLE_LOGGING",
  "VSCODE_AMD_ENTRYPOINT",
  "VSCODE_CODE_CACHE_PATH",
  "VSCODE_CRASH_REPORTER_PROCESS_TYPE",
  "VSCODE_CWD",
  "VSCODE_ESM_ENTRYPOINT",
  "VSCODE_HANDLES_UNCAUGHT_ERRORS",
  "VSCODE_IPC_HOOK",
  "VSCODE_IPC_HOOK_CLI",
  "VSCODE_NLS_CONFIG",
  "VSCODE_PID",
  "VSCODE_PIPE_LOGGING",
  "VSCODE_VERBOSE_LOGGING"
]);

/** Builds a clean user-shell environment without Extension Host / Electron-as-Node leakage. */
export function buildCleanLocalPtyEnv(extraEnv?: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || EXTENSION_HOST_ENV_BLACKLIST.has(key)) {
      continue;
    }
    env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value !== undefined) {
        env[key] = value;
      }
    }
  }
  return env;
}

export interface SpawnLocalPtyOptions {
  shell?: string;
  args?: string[];
  cwd?: string;
  cols: number;
  rows: number;
  env?: NodeJS.ProcessEnv;
}

const FRAME_DATA = 0x44; // 'D'
const FRAME_RESIZE = 0x52; // 'R'

const PYTHON_PTY_HELPER = `
import errno, fcntl, os, pty, select, signal, struct, sys, termios

shell = sys.argv[1]
cols = max(1, int(sys.argv[2]))
rows = max(1, int(sys.argv[3]))
shell_args = sys.argv[4:]

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except OSError:
        pass

pid, master_fd = pty.fork()
if pid == 0:
    try:
        os.execvp(shell, [shell] + shell_args)
    except OSError as exc:
        sys.stderr.write(f"exec failed: {exc}\\n")
        os._exit(127)

set_winsize(master_fd, rows, cols)

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
stdin_buf = bytearray()
stdin_open = True

def handle_term(_signum, _frame):
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        pass
    os._exit(0)

signal.signal(signal.SIGTERM, handle_term)
signal.signal(signal.SIGINT, handle_term)

def write_all(fd, data):
    view = memoryview(data)
    while view:
        try:
            n = os.write(fd, view)
            if n <= 0:
                break
            view = view[n:]
        except OSError as exc:
            if exc.errno == errno.EINTR:
                continue
            break

while True:
    rfds = [master_fd]
    if stdin_open:
        rfds.append(stdin_fd)
    try:
        readable, _, _ = select.select(rfds, [], [], 0.25)
    except (OSError, ValueError):
        break

    if master_fd in readable:
        try:
            chunk = os.read(master_fd, 16384)
        except OSError as exc:
            if exc.errno in (errno.EIO, errno.EBADF):
                break
            continue
        if not chunk:
            break
        write_all(stdout_fd, chunk)

    if stdin_open and stdin_fd in readable:
        try:
            incoming = os.read(stdin_fd, 16384)
        except OSError:
            incoming = b""
        if not incoming:
            stdin_open = False
            try:
                os.killpg(pid, signal.SIGHUP)
            except OSError:
                pass
            break
        stdin_buf.extend(incoming)
        while len(stdin_buf) >= 5:
            kind = stdin_buf[0]
            length = struct.unpack(">I", stdin_buf[1:5])[0]
            if len(stdin_buf) < 5 + length:
                break
            payload = bytes(stdin_buf[5:5 + length])
            del stdin_buf[:5 + length]
            if kind == 0x44:
                write_all(master_fd, payload)
            elif kind == 0x52:
                try:
                    c_str, r_str = payload.decode("utf-8").split(":", 1)
                    set_winsize(master_fd, max(1, int(r_str)), max(1, int(c_str)))
                except Exception:
                    pass

    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            # Drain any trailing output from master_fd
            while True:
                r2, _, _ = select.select([master_fd], [], [], 0.02)
                if not r2:
                    break
                try:
                    tail = os.read(master_fd, 16384)
                    if not tail:
                        break
                    write_all(stdout_fd, tail)
                except OSError:
                    break
            code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
            os._exit(code if code >= 0 else 128 - code)
    except ChildProcessError:
        break

try:
    os.close(master_fd)
except OSError:
    pass
try:
    _, status = os.waitpid(pid, 0)
    code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else (status >> 8)
    os._exit(code if code >= 0 else 128 - code)
except ChildProcessError:
    os._exit(0)
`;

function encodeFrame(kind: number, payload: Buffer): Buffer {
  const header = Buffer.allocUnsafe(5);
  header.writeUInt8(kind, 0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

function resolveDefaultPosixShell(): { shell: string; args: string[] } {
  const envShell = process.env.SHELL?.trim();
  const shell = envShell && fs.existsSync(envShell) ? envShell : "/bin/sh";
  const base = shell.split("/").pop() ?? "";
  const args = base === "zsh" || base === "bash" || base === "fish" ? ["-l"] : [];
  return { shell, args };
}

export function spawnPythonPty(options: SpawnLocalPtyOptions): LocalPtyProcess | undefined {
  if (process.platform === "win32") {
    return undefined;
  }

  const defaults = resolveDefaultPosixShell();
  const shell = options.shell?.trim() || defaults.shell;
  const shellArgs = options.args ?? defaults.args;
  const cols = Math.max(1, Math.floor(options.cols || 120));
  const rows = Math.max(1, Math.floor(options.rows || 36));
  const cwd = options.cwd && fs.existsSync(options.cwd) ? options.cwd : os.homedir();

  const child: ChildProcess = spawn(
    "python3",
    ["-u", "-c", PYTHON_PTY_HELPER, shell, String(cols), String(rows), ...shellArgs],
    {
      cwd,
      env: buildCleanLocalPtyEnv(options.env),
      stdio: ["pipe", "pipe", "ignore"]
    }
  );

  const dataListeners: Array<(data: string) => void> = [];
  const exitListeners: Array<(info: LocalPtyExitInfo) => void> = [];
  const decoder = new TextDecoder("utf-8");
  let exited = false;

  const emitExit = (exitCode: number, spawnError?: string): void => {
    if (exited) {
      return;
    }
    exited = true;
    const tail = decoder.decode();
    if (tail) {
      for (const listener of dataListeners) {
        listener(tail);
      }
    }
    for (const listener of exitListeners) {
      listener(spawnError ? { exitCode, spawnError } : { exitCode });
    }
  };

  child.stdout?.on("data", (chunk: Buffer) => {
    const text = decoder.decode(chunk, { stream: true });
    if (!text) {
      return;
    }
    for (const listener of dataListeners) {
      listener(text);
    }
  });

  child.on("error", (err) => {
    emitExit(1, err instanceof Error ? err.message : String(err));
  });

  child.on("exit", (code) => {
    emitExit(typeof code === "number" ? code : 0);
  });

  return {
    backend: "python3",
    write(data: string) {
      if (exited || !data || !child.stdin || child.stdin.destroyed) {
        return;
      }
      child.stdin.write(encodeFrame(FRAME_DATA, Buffer.from(data, "utf8")));
    },
    resize(nextCols: number, nextRows: number) {
      if (exited || !child.stdin || child.stdin.destroyed) {
        return;
      }
      const c = Math.max(1, Math.floor(nextCols));
      const r = Math.max(1, Math.floor(nextRows));
      child.stdin.write(encodeFrame(FRAME_RESIZE, Buffer.from(`${c}:${r}`, "utf8")));
    },
    onData(listener) {
      dataListeners.push(listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    kill() {
      if (exited) {
        return;
      }
      try {
        child.stdin?.end();
      } catch {
        // Ignore stdin close failures
      }
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill failures
      }
    }
  };
}
