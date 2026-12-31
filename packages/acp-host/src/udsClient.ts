import * as crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as net from "node:net";
import type {
  AcpHostClientRequest,
  AcpHostEvent,
  AcpHostSnapshot,
  AcpPermissionOutcome,
  AcpSendOptions,
  IncomingAcpImage
} from "./types.js";

/** Quick liveness probe for an `AcpHostUdsServer` Unix Domain Socket. */
export function probeAcpHostSocket(socketPath: string, timeoutMs = 400): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ path: socketPath });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/**
 * Client for attaching to a live `arp-acp` host over its Unix Domain Socket.
 * Emits `"event"` (`AcpHostEvent`) and `"close"` when disconnected.
 */
export class AcpHostSocketClient extends EventEmitter {
  private socket?: net.Socket;
  private buffer = "";
  private closed = false;
  private readonly pendingSnapshotResolvers = new Map<
    string,
    { resolve: (snap: AcpHostSnapshot) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly pendingAckResolvers = new Map<
    string,
    {
      resolve: (ack: { ok: boolean; error?: string }) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(readonly socketPath: string) {
    super();
  }

  async connect(timeoutMs = 5_000): Promise<AcpHostSnapshot> {
    await new Promise<void>((resolve, reject) => {
      const socket = net.createConnection({ path: this.socketPath });
      this.socket = socket;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          socket.destroy();
          reject(new Error(`Timed out connecting to ACP host socket: ${this.socketPath}`));
        }
      }, timeoutMs);

      socket.once("connect", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      });
      socket.once("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });

    const socket = this.socket!;
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.once("close", () => this.handleClose());
    socket.once("error", () => this.handleClose());

    return this.attach(timeoutMs);
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    let nl = this.buffer.indexOf("\n");
    while (nl !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line) {
        try {
          const event = JSON.parse(line) as AcpHostEvent;
          if (event.type === "snapshot" && event.id) {
            const pending = this.pendingSnapshotResolvers.get(event.id);
            if (pending) {
              this.pendingSnapshotResolvers.delete(event.id);
              clearTimeout(pending.timer);
              pending.resolve(event.snapshot);
            }
          }
          if (event.type === "ack" && event.id) {
            const pending = this.pendingAckResolvers.get(event.id);
            if (pending) {
              this.pendingAckResolvers.delete(event.id);
              clearTimeout(pending.timer);
              pending.resolve({ ok: event.ok, ...(event.error ? { error: event.error } : {}) });
            }
          }
          this.emit("event", event);
        } catch {
          /* ignore malformed line */
        }
      }
      nl = this.buffer.indexOf("\n");
    }
  }

  private rejectPendingRequests(message: string): void {
    for (const [id, pending] of this.pendingSnapshotResolvers) {
      this.pendingSnapshotResolvers.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    for (const [id, pending] of this.pendingAckResolvers) {
      this.pendingAckResolvers.delete(id);
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
  }

  private handleClose(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.rejectPendingRequests("ACP host socket closed");
    this.emit("close");
  }

  private writeRequest(req: AcpHostClientRequest): void {
    if (!this.socket || this.socket.destroyed || !this.socket.writable) {
      throw new Error("ACP host socket is not connected");
    }
    this.socket.write(`${JSON.stringify(req)}\n`);
  }

  attach(timeoutMs = 5_000): Promise<AcpHostSnapshot> {
    const id = crypto.randomUUID();
    return new Promise<AcpHostSnapshot>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingSnapshotResolvers.delete(id);
        reject(new Error("Timed out waiting for ACP host snapshot"));
      }, timeoutMs);
      this.pendingSnapshotResolvers.set(id, { resolve, reject, timer });
      try {
        this.writeRequest({ type: "attach", id });
      } catch (err) {
        this.pendingSnapshotResolvers.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  sendMessage(
    text: string,
    images?: IncomingAcpImage[],
    options?: AcpSendOptions,
    timeoutMs = 15_000
  ): Promise<{ ok: boolean; error?: string }> {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAckResolvers.delete(id);
        reject(new Error("Timed out waiting for send acknowledgement"));
      }, timeoutMs);
      this.pendingAckResolvers.set(id, { resolve, reject, timer });
      try {
        this.writeRequest({
          type: "send",
          id,
          text,
          images,
          ...(options?.contextPrefix !== undefined ? { contextPrefix: options.contextPrefix } : {}),
          ...(options?.pipelineId !== undefined ? { pipelineId: options.pipelineId } : {}),
          ...(options?.messageKind !== undefined ? { messageKind: options.messageKind } : {}),
          ...(options?.wakeupEventIds !== undefined ? { wakeupEventIds: options.wakeupEventIds } : {}),
          ...(options?.suppressUserEcho !== undefined ? { suppressUserEcho: options.suppressUserEcho } : {})
        });
      } catch (error) {
        this.pendingAckResolvers.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  annotateMessage(
    messageId: string,
    pipelineId: string,
    timeoutMs = 10_000
  ): Promise<{ ok: boolean; error?: string }> {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAckResolvers.delete(id);
        reject(new Error("Timed out waiting for annotateMessage acknowledgement"));
      }, timeoutMs);
      this.pendingAckResolvers.set(id, { resolve, reject, timer });
      try {
        this.writeRequest({ type: "annotateMessage", id, messageId, pipelineId });
      } catch (error) {
        this.pendingAckResolvers.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  cancel(): void {
    this.writeRequest({ type: "cancel", id: crypto.randomUUID() });
  }

  setMode(modeId: string): void {
    this.writeRequest({ type: "setMode", id: crypto.randomUUID(), modeId });
  }

  setConfigOption(params: {
    configId: string;
    value: string | boolean;
    valueType?: "select" | "boolean";
    source?: "configOption" | "mode" | "model";
  }): void {
    this.writeRequest({ type: "setConfigOption", id: crypto.randomUUID(), ...params });
  }

  resolvePermission(requestId: string, outcome: AcpPermissionOutcome): void {
    this.writeRequest({ type: "resolvePermission", id: crypto.randomUUID(), requestId, outcome });
  }

  reconnect(): void {
    this.writeRequest({ type: "reconnect", id: crypto.randomUUID() });
  }

  compact(): Promise<{ ok: boolean; error?: string }> {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAckResolvers.delete(id);
        reject(new Error("Timed out waiting for compact acknowledgement"));
      }, 120_000);
      this.pendingAckResolvers.set(id, { resolve, reject, timer });
      try {
        this.writeRequest({ type: "compact", id });
      } catch (error) {
        this.pendingAckResolvers.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.rejectPendingRequests("ACP host socket closed");
    }
    this.socket?.destroy();
    this.socket = undefined;
    this.removeAllListeners();
  }
}
