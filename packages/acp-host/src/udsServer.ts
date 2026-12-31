import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import type { AcpSessionHost } from "./sessionHost.js";
import type { AcpHostClientRequest, AcpHostEvent } from "./types.js";

/**
 * NDJSON-over-Unix-Domain-Socket bridge for a live `AcpSessionHost`.
 * Allows external rich UIs (e.g. VS Code AcpChatPanel) to attach to the live
 * session running inside an `hc` terminal without spawning a duplicate ACP process.
 */
export class AcpHostUdsServer {
  private server?: net.Server;
  private readonly clients = new Set<net.Socket>();
  private readonly onHostEvent: (event: AcpHostEvent) => void;

  constructor(
    private readonly host: AcpSessionHost,
    readonly socketPath: string
  ) {
    this.onHostEvent = (event) => this.broadcast(event);
  }

  async start(): Promise<void> {
    await fs.mkdir(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    // Remove stale socket file if no active server is listening on it.
    await this.removeStaleSocket();

    this.host.on("event", this.onHostEvent);

    await new Promise<void>((resolve, reject) => {
      const server = net.createServer((socket) => this.handleConnection(socket));
      this.server = server;
      server.once("error", reject);
      server.listen(this.socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });

    await fs.chmod(this.socketPath, 0o600).catch(() => undefined);
  }

  private async removeStaleSocket(): Promise<void> {
    try {
      await fs.lstat(this.socketPath);
    } catch {
      return;
    }
    const alive = await new Promise<boolean>((resolve) => {
      const probe = net.createConnection({ path: this.socketPath });
      const timer = setTimeout(() => {
        probe.destroy();
        resolve(false);
      }, 300);
      probe.once("connect", () => {
        clearTimeout(timer);
        probe.destroy();
        resolve(true);
      });
      probe.once("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
    });
    if (alive) {
      throw new Error(`ACP host socket already in use: ${this.socketPath}`);
    }
    await fs.unlink(this.socketPath).catch(() => undefined);
  }

  private handleConnection(socket: net.Socket): void {
    this.clients.add(socket);
    let buffer = "";

    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          void this.handleLine(socket, line);
        }
        nl = buffer.indexOf("\n");
      }
    });

    const cleanup = () => {
      this.clients.delete(socket);
    };
    socket.once("close", cleanup);
    socket.once("error", cleanup);
  }

  private async handleLine(socket: net.Socket, line: string): Promise<void> {
    let req: AcpHostClientRequest;
    try {
      req = JSON.parse(line) as AcpHostClientRequest;
    } catch {
      this.send(socket, { type: "error", message: "Invalid JSON request" });
      return;
    }

    try {
      switch (req.type) {
        case "attach":
          this.send(socket, {
            type: "snapshot",
            id: req.id,
            snapshot: this.host.getSnapshot()
          });
          return;
        case "ping":
          this.send(socket, { type: "pong", id: req.id });
          return;
        case "send": {
          const sendOptions = {
            ...(req.contextPrefix !== undefined ? { contextPrefix: req.contextPrefix } : {}),
            ...(req.pipelineId !== undefined ? { pipelineId: req.pipelineId } : {}),
            ...(req.messageKind !== undefined ? { messageKind: req.messageKind } : {}),
            ...(req.wakeupEventIds !== undefined ? { wakeupEventIds: req.wakeupEventIds } : {}),
            ...(req.suppressUserEcho !== undefined ? { suppressUserEcho: req.suppressUserEcho } : {})
          };
          const result = this.host.submitMessage(req.text ?? "", req.images ?? [], sendOptions);
          if (!result.accepted) {
            this.send(socket, { type: "ack", id: req.id, ok: false, error: result.reason });
            this.send(socket, {
              type: "error",
              id: req.id,
              message: result.reason ?? "Session is busy"
            });
            return;
          }
          if (req.messageKind === "pipeline_event" || req.wakeupEventIds?.length) {
            try {
              await result.persisted;
            } catch (persistErr) {
              const message = persistErr instanceof Error ? persistErr.message : String(persistErr);
              this.send(socket, { type: "ack", id: req.id, ok: false, error: message });
              return;
            }
          }
          this.send(socket, { type: "ack", id: req.id, ok: true });
          await result.done;
          return;
        }
        case "annotateMessage": {
          const updated = await this.host.annotateMessage(req.messageId, req.pipelineId);
          this.send(socket, {
            type: "ack",
            id: req.id,
            ok: Boolean(updated),
            ...(updated ? {} : { error: "Message not found." })
          });
          return;
        }
        case "cancel":
          await this.host.cancel();
          this.send(socket, { type: "ack", id: req.id, ok: true });
          return;
        case "setMode":
          await this.host.setMode(req.modeId);
          this.send(socket, { type: "ack", id: req.id, ok: true });
          return;
        case "setConfigOption":
          await this.host.setConfigOption({
            configId: req.configId,
            value: req.value,
            valueType: req.valueType,
            source: req.source
          });
          this.send(socket, { type: "ack", id: req.id, ok: true });
          return;
        case "resolvePermission": {
          const ok = this.host.resolvePermission(req.requestId, req.outcome);
          this.send(socket, { type: "ack", id: req.id, ok });
          return;
        }
        case "reconnect":
          this.send(socket, { type: "ack", id: req.id, ok: true });
          await this.host.reconnect();
          return;
        case "compact": {
          const ok = await this.host.compactLongChat();
          this.send(socket, {
            type: "ack",
            id: req.id,
            ok,
            ...(ok ? {} : { error: "Long Chat compaction is unavailable or the agent is busy." })
          });
          return;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (req.type === "compact" || req.type === "send" || req.type === "annotateMessage") {
        this.send(socket, { type: "ack", id: req.id, ok: false, error: message });
        return;
      }
      this.send(socket, { type: "error", id: req.id, message });
    }
  }

  private send(socket: net.Socket, event: AcpHostEvent): void {
    if (socket.destroyed || !socket.writable) {
      return;
    }
    try {
      socket.write(`${JSON.stringify(event)}\n`);
    } catch {
      /* ignore broken pipe */
    }
  }

  private broadcast(event: AcpHostEvent): void {
    if (!this.clients.size) {
      return;
    }
    const payload = `${JSON.stringify(event)}\n`;
    for (const client of this.clients) {
      if (client.destroyed || !client.writable) {
        continue;
      }
      try {
        client.write(payload);
      } catch {
        /* ignore */
      }
    }
  }

  async close(): Promise<void> {
    this.host.off("event", this.onHostEvent);
    for (const client of this.clients) {
      client.destroy();
    }
    this.clients.clear();
    if (this.server) {
      const server = this.server;
      this.server = undefined;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await fs.unlink(this.socketPath).catch(() => undefined);
  }
}
