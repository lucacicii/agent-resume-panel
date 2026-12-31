import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  dispatchBridgeRegistryDir,
  dispatchSocketPath,
  listDispatchableProviders,
  providerRegistry,
  resolveDispatchProvider,
  type DispatchRegistryEntry,
  type DispatchRpcRequest,
  type DispatchRpcResponse
} from "@agent-resume/core";

export const DISPATCH_CHAT_ENV = "AGENT_RESUME_DISPATCH_CHAT_ID";

const RPC_TIMEOUT_MS = 20_000;

function jsonResult(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload)
      }
    ]
  };
}

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }]
  };
}

class DispatchTransportError extends Error {
  /** True only when the request was never written (safe to retry on another bridge). */
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "DispatchTransportError";
    this.retryable = retryable;
  }
}

function isProcessDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ESRCH";
  }
}

function resolveDispatchSocketCandidates(panelHome: string, chatId: string): string[] {
  const candidates: Array<{ socketPath: string; updatedAt: number }> = [];
  const registryDir = dispatchBridgeRegistryDir(panelHome, chatId);
  try {
    const files = fs.readdirSync(registryDir);
    for (const file of files) {
      if (!file.endsWith(".json")) {
        continue;
      }
      const entryPath = `${registryDir}/${file}`;
      let entry: Partial<DispatchRegistryEntry>;
      try {
        entry = JSON.parse(fs.readFileSync(entryPath, "utf8")) as Partial<DispatchRegistryEntry>;
      } catch {
        continue;
      }
      if (typeof entry.socketPath !== "string" || !entry.socketPath) {
        continue;
      }
      if (typeof entry.pid === "number" && isProcessDead(entry.pid)) {
        try {
          fs.unlinkSync(entryPath);
        } catch {
          // Best-effort stale entry cleanup.
        }
        if (process.platform !== "win32") {
          try {
            fs.unlinkSync(entry.socketPath);
          } catch {
            // Best-effort stale socket cleanup.
          }
        }
        continue;
      }
      candidates.push({
        socketPath: entry.socketPath,
        updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0
      });
    }
  } catch {
    // No registry dir yet.
  }

  candidates.sort((a, b) => b.updatedAt - a.updatedAt);
  const ordered = candidates.map((entry) => entry.socketPath);
  const fallback = dispatchSocketPath(panelHome, chatId);
  if (!ordered.includes(fallback)) {
    ordered.push(fallback);
  }
  return ordered;
}

export function callDispatchBridge(
  socketPath: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = RPC_TIMEOUT_MS
): Promise<unknown> {
  const socket = net.createConnection(socketPath);
  const request: DispatchRpcRequest = { id: randomUUID(), method, params };
  let buffer = "";
  let settled = false;
  let connected = false;

  return new Promise<unknown>((resolve, reject) => {
    const settle = (fn: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      fn();
    };

    const timer = setTimeout(() => {
      // The request may already have been executed; do not retry mutating calls elsewhere.
      settle(() => reject(new DispatchTransportError("Dispatch bridge timed out.", false)));
    }, timeoutMs);

    socket.setEncoding("utf8");
    socket.on("connect", () => {
      connected = true;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(buffer.slice(0, newline));
      } catch {
        settle(() => reject(new Error("Dispatch bridge returned an invalid response.")));
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        settle(() => reject(new Error("Dispatch bridge returned an invalid response.")));
        return;
      }
      const response = parsed as DispatchRpcResponse;
      if (response.id !== undefined && response.id !== request.id) {
        settle(() => reject(new Error("Dispatch bridge returned a mismatched response.")));
        return;
      }
      if (typeof response.error === "string" && response.error) {
        settle(() => reject(new Error(response.error)));
      } else if ("result" in response) {
        settle(() => resolve(response.result));
      } else {
        settle(() => reject(new Error("Dispatch bridge returned an invalid response.")));
      }
    });
    socket.on("error", (error: Error) => {
      settle(() =>
        reject(
          new DispatchTransportError(
            `Dispatch bridge unavailable (${error.message}). Is the Agent Resume Panel extension running in VS Code?`,
            !connected
          )
        )
      );
    });
    socket.on("close", () => {
      settle(() =>
        reject(
          new DispatchTransportError(
            "Dispatch bridge closed the connection without a response.",
            !connected
          )
        )
      );
    });
  });
}

async function callDispatchBridgeWithFailover(
  panelHome: string,
  chatId: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = RPC_TIMEOUT_MS
): Promise<unknown> {
  const candidates = resolveDispatchSocketCandidates(panelHome, chatId);
  let lastError: unknown;
  for (const socketPath of candidates) {
    try {
      return await callDispatchBridge(socketPath, method, params, timeoutMs);
    } catch (error) {
      if (!(error instanceof DispatchTransportError) || !error.retryable) {
        throw error;
      }
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Dispatch bridge unavailable. Is the Agent Resume Panel extension running in VS Code?");
}

/**
 * Register the dispatcher-only tools. Only active when this MCP process was attached to a
 * Long Chat ACP session (chat id passed through env by the extension).
 */
export function registerDispatchTools(
  server: McpServer,
  options: { panelHome: string; chatId: string }
): void {
  const chatId = options.chatId;

  const run = async (method: string, params: Record<string, unknown>, timeoutMs?: number) => {
    try {
      return jsonResult(
        await callDispatchBridgeWithFailover(options.panelHome, chatId, method, { ...params, chatId }, timeoutMs)
      );
    } catch (error) {
      return errorResult(error instanceof Error ? error.message : String(error));
    }
  };

  const availableProviders = listDispatchableProviders(providerRegistry);
  const providerListText = availableProviders.map((entry) => entry.id).join(", ");

  server.registerTool(
    "dispatch_task",
    {
      title: "Dispatch coding task to a project",
      description:
        "Launch a coding agent (defaults to the first installed dispatchable CLI, preferring omp) in a Herdr terminal rooted at the given project directory with the given prompt. The worker is tracked under this Long Chat dispatcher; returns a task_id for monitoring. When project_path is omitted, the active VS Code workspace folder is used.",
      inputSchema: {
        project_path: z
          .string()
          .optional()
          .describe("Target project directory (absolute path or ~/...); omit to use the active VS Code workspace folder."),
        prompt: z.string().describe("Task prompt for the worker agent."),
        provider: z
          .string()
          .optional()
          .describe(
            `CLI provider id (default: first installed dispatchable CLI, preferring omp). Supported: ${providerListText}. Common aliases such as claude-code or antigravity are normalized automatically.`
          ),
        name: z.string().optional().describe("Optional terminal/worker name."),
        output_file: z
          .string()
          .optional()
          .describe("Optional absolute file path where the worker writes its plan/review/report; wait_task and read_task read it first when present.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (input) => {
      const normalizedProvider = input.provider
        ? resolveDispatchProvider(input.provider, providerRegistry)?.id ?? input.provider
        : undefined;
      return run("dispatch_task", {
        ...(input.project_path ? { projectPath: input.project_path } : {}),
        prompt: input.prompt,
        ...(normalizedProvider ? { provider: normalizedProvider } : {}),
        ...(input.name ? { name: input.name } : {}),
        ...(input.output_file ? { outputFile: input.output_file } : {})
      });
    }
  );

  server.registerTool(
    "list_tasks",
    {
      title: "List dispatched workers",
      description:
        "List all workers dispatched by this Long Chat, with live status (working/blocked/error/done/stopped/idle), project path and provider.",
      inputSchema: {
        status: z
          .enum(["working", "blocked", "error", "done", "stopped", "idle", "unknown"])
          .optional()
          .describe("Optional status filter.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => run("list_tasks", input.status ? { status: input.status } : {})
  );

  server.registerTool(
    "wait_task",
    {
      title: "Wait for dispatched worker to finish or block",
      description:
        "Block on Herdr status events (no polling loop) until a dispatched worker reaches idle, done, stopped, blocked, or error, or until timeout_sec elapses. Returns the worker's final status plus a compact result preview (default 1200 chars, max 4000) and outputFile path containing the full output so you can chain Plan -> Implement -> Review -> Counter-review without bloating Long Chat context.",
      inputSchema: {
        task_id: z.string().describe("Task id returned by dispatch_task."),
        timeout_sec: z
          .number()
          .int()
          .min(1)
          .max(600)
          .optional()
          .describe("Max seconds to wait before returning current state (default 180, max 600)."),
        preview_chars: z
          .number()
          .int()
          .min(100)
          .max(4000)
          .optional()
          .describe("Max characters of inline result preview to return (default 1200, max 4000); full text is always saved to outputFile.")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) => {
      const timeoutSec = input.timeout_sec ?? 180;
      const rpcTimeoutMs = Math.max(RPC_TIMEOUT_MS, (timeoutSec + 15) * 1000);
      return run(
        "wait_task",
        {
          taskId: input.task_id,
          timeoutSec,
          ...(input.preview_chars ? { previewChars: input.preview_chars } : {})
        },
        rpcTimeoutMs
      );
    }
  );

  server.registerTool(
    "send_task",
    {
      title: "Send message to dispatched worker",
      description:
        "Send a follow-up instruction to a running dispatched worker terminal (e.g., send Agent B's review back to Agent A for counter-review and fixes). If file_path is provided or text is long/multi-line, the payload is safely handed off via a file reference on a single terminal line so interactive TUIs are never corrupted by embedded newlines.",
      inputSchema: {
        task_id: z.string().describe("Task id returned by dispatch_task."),
        text: z.string().describe("Instruction text (or concise directive when paired with file_path)."),
        file_path: z
          .string()
          .optional()
          .describe("Optional absolute file path (e.g. outputFile from wait_task/read_task) for the worker to read in full.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (input) =>
      run("send_task", {
        taskId: input.task_id,
        text: input.text,
        ...(input.file_path ? { filePath: input.file_path } : {})
      })
  );

  server.registerTool(
    "stop_task",
    {
      title: "Stop dispatched worker",
      description:
        "Kill a dispatched worker terminal, verify exit (throws if still live or Herdr cannot be refreshed), and mark the task stopped with stopReason='coordinator' (distinct from done/error); any concurrent wait_task resolves as stopped.",
      inputSchema: {
        task_id: z.string().describe("Task id returned by dispatch_task.")
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (input) => run("stop_task", { taskId: input.task_id })
  );

  server.registerTool(
    "read_task",
    {
      title: "Read dispatched worker output and screen",
      description:
        "Read a dispatched worker's latest clean result (from its output_file or CLI session transcript, saved to outputFile for handoff) plus the trailing lines of its terminal screen.",
      inputSchema: {
        task_id: z.string().describe("Task id returned by dispatch_task."),
        lines: z.number().int().positive().optional().describe("Number of trailing screen lines (default 40, max 200)."),
        preview_chars: z
          .number()
          .int()
          .min(100)
          .max(4000)
          .optional()
          .describe("Max characters of inline result preview to return (default 1200, max 4000).")
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (input) =>
      run("read_task", {
        taskId: input.task_id,
        ...(input.lines ? { lines: input.lines } : {}),
        ...(input.preview_chars ? { previewChars: input.preview_chars } : {})
      })
  );
}
