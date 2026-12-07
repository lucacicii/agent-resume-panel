import * as readline from "node:readline";
import { PROVIDER_LABELS } from "./agentRegistry.js";
import { emitOsc7501, emitTerminalTitle } from "./osc7501.js";
import type { AcpSessionHost } from "./sessionHost.js";
import type {
  AcpHostEvent,
  AcpPendingPermission,
  AcpToolCallInfo
} from "./types.js";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
  gray: "\x1b[90m"
};

export interface AcpTuiOptions {
  host: AcpSessionHost;
  onExit: () => Promise<void> | void;
}

export class AcpTerminalTui {
  private rl?: readline.Interface;
  private activeAssistantId?: string;
  private printedTextLen = 0;
  private printedThinkingHint = false;
  private lastToolStates = new Map<string, string>();
  private pendingPermission?: AcpPendingPermission;
  private lastSigintAt = 0;
  private lastOscState?: string;
  private pasteBuffer: string[] = [];
  private pasteTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private readonly onHostEvent: (event: AcpHostEvent) => void;

  constructor(private readonly options: AcpTuiOptions) {
    this.onHostEvent = (event) => this.handleHostEvent(event);
  }

  start(): void {
    const snap = this.options.host.getSnapshot();
    const providerLabel = PROVIDER_LABELS[snap.record.provider] || snap.record.provider;

    emitTerminalTitle(`${providerLabel} · ${snap.record.title}`);
    this.reportOsc("idle");

    this.writeln(
      `${ANSI.bold}${ANSI.cyan}ACP Chat${ANSI.reset} ${ANSI.bold}${providerLabel}${ANSI.reset} ${ANSI.dim}(${snap.record.id.slice(0, 8)})${ANSI.reset}`
    );
    this.writeln(`${ANSI.dim}cwd: ${snap.record.projectPath}${ANSI.reset}`);
    if (snap.socketPath) {
      this.writeln(`${ANSI.dim}sock: ${snap.socketPath}${ANSI.reset}`);
    }
    this.writeln(`${ANSI.dim}Type a message, /help for commands, Ctrl+C to cancel.${ANSI.reset}\n`);

    // Replay last few messages so resuming a session shows immediate context.
    const recent = snap.messages.slice(-6);
    if (recent.length) {
      this.writeln(`${ANSI.dim}--- recent history (${recent.length}/${snap.messages.length}) ---${ANSI.reset}`);
      for (const msg of recent) {
        if (msg.role === "user") {
          this.writeln(`${ANSI.cyan}> ${msg.text}${ANSI.reset}`);
        } else if (msg.role === "assistant" && msg.text) {
          this.writeln(`${msg.text}\n`);
        }
      }
      this.writeln(`${ANSI.dim}--- end history ---${ANSI.reset}\n`);
    }

    this.options.host.on("event", this.onHostEvent);

    this.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: Boolean(process.stdin.isTTY)
    });

    this.rl.on("line", (line) => {
      if (this.pendingPermission) {
        void this.handleLine(line);
        return;
      }
      // Coalesce multi-line pastes arriving in the same burst (35ms window) into one prompt.
      this.pasteBuffer.push(line);
      if (this.pasteTimer) {
        clearTimeout(this.pasteTimer);
      }
      this.pasteTimer = setTimeout(() => {
        const combined = this.pasteBuffer.join("\n");
        this.pasteBuffer = [];
        this.pasteTimer = undefined;
        void this.handleLine(combined);
      }, 35);
    });

    this.rl.on("SIGINT", () => {
      void this.handleSigint();
    });

    this.rl.on("close", () => {
      if (!this.closed) {
        void this.options.onExit();
      }
    });

    this.showPrompt();
  }

  private getAppName(): string {
    return this.options.host.getRecord()?.provider || "acp";
  }

  private reportOsc(
    state: "idle" | "working" | "done" | "blocked" | "error",
    kind?: "permission"
  ): void {
    const progress = this.options.host.getPlanProgress();
    const key = `${state}:${kind ?? ""}:${progress ?? ""}`;
    if (key === this.lastOscState) {
      return;
    }
    this.lastOscState = key;
    emitOsc7501({
      state,
      app: this.getAppName(),
      kind,
      progress
    });
  }

  private writeln(text = ""): void {
    process.stdout.write(`${text}\n`);
  }

  private clearPromptLine(): void {
    if (process.stdout.isTTY) {
      readline.clearLine(process.stdout, 0);
      readline.cursorTo(process.stdout, 0);
    }
  }

  private showPrompt(): void {
    if (!this.rl || this.closed) {
      return;
    }
    const snap = this.options.host.getSnapshot();
    if (this.pendingPermission) {
      this.rl.setPrompt(`${ANSI.yellow}permission [1-${this.pendingPermission.options.length}, 0=cancel]> ${ANSI.reset}`);
      this.rl.prompt(true);
      return;
    }
    if (snap.isRunning || snap.isConnecting) {
      return;
    }
    this.rl.setPrompt(`${ANSI.cyan}> ${ANSI.reset}`);
    this.rl.prompt(true);
  }

  private async handleSigint(): Promise<void> {
    const snap = this.options.host.getSnapshot();
    if (snap.isRunning || this.pendingPermission) {
      this.clearPromptLine();
      this.writeln(`${ANSI.yellow}[cancelling turn...]${ANSI.reset}`);
      await this.options.host.cancel();
      this.showPrompt();
      return;
    }
    const now = Date.now();
    if (now - this.lastSigintAt < 1500) {
      this.writeln("");
      await this.options.onExit();
      return;
    }
    this.lastSigintAt = now;
    this.clearPromptLine();
    this.writeln(`${ANSI.dim}Press Ctrl+C again or type /exit to quit.${ANSI.reset}`);
    this.showPrompt();
  }

  private async handleLine(rawLine: string): Promise<void> {
    const line = rawLine.trim();
    if (!line) {
      this.showPrompt();
      return;
    }

    if (this.pendingPermission) {
      const pending = this.pendingPermission;
      if (line === "0" || line.toLowerCase() === "c" || line.toLowerCase() === "cancel") {
        this.options.host.resolvePermission(pending.requestId, { outcome: "cancelled" });
        return;
      }
      const idx = Number.parseInt(line, 10);
      if (Number.isInteger(idx) && idx >= 1 && idx <= pending.options.length) {
        const chosen = pending.options[idx - 1];
        this.options.host.resolvePermission(pending.requestId, {
          outcome: "selected",
          optionId: chosen.optionId
        });
        return;
      }
      this.writeln(
        `${ANSI.yellow}Enter 1-${pending.options.length} or 0 to cancel.${ANSI.reset}`
      );
      this.showPrompt();
      return;
    }

    if (line === "/exit" || line === "/quit") {
      await this.options.onExit();
      return;
    }
    if (line === "/help") {
      this.writeln(
        [
          `${ANSI.bold}Commands:${ANSI.reset}`,
          `  /mode [id]       Show or switch ACP mode`,
          `  /config          Show ACP config options`,
          `  /status          Show session status & socket path`,
          `  /cancel          Cancel active turn`,
          `  /reconnect       Reconnect ACP agent process`,
          `  /exit            Quit arp-acp`
        ].join("\n")
      );
      this.showPrompt();
      return;
    }
    if (line === "/status") {
      const snap = this.options.host.getSnapshot();
      this.writeln(
        `${ANSI.dim}chatId=${snap.record.id} provider=${snap.record.provider} status=${snap.status} acpSession=${snap.record.acpSessionId ?? "-"} sock=${snap.socketPath ?? "-"}${ANSI.reset}`
      );
      this.showPrompt();
      return;
    }
    if (line === "/config") {
      const snap = this.options.host.getSnapshot();
      if (!snap.configOptions.length) {
        this.writeln(`${ANSI.dim}(no config options reported)${ANSI.reset}`);
      } else {
        for (const opt of snap.configOptions) {
          this.writeln(`  ${ANSI.bold}${opt.id}${ANSI.reset} (${opt.name}): ${String(opt.currentValue)}`);
        }
      }
      this.showPrompt();
      return;
    }
    if (line === "/mode" || line.startsWith("/mode ")) {
      const arg = line.slice(5).trim();
      const snap = this.options.host.getSnapshot();
      if (!arg) {
        const list = snap.modes
          .map((m) => (m.id === snap.modeId ? `* ${m.id} (${m.name})` : `  ${m.id} (${m.name})`))
          .join("\n");
        this.writeln(list || `${ANSI.dim}(no modes reported)${ANSI.reset}`);
        this.showPrompt();
        return;
      }
      try {
        await this.options.host.setMode(arg);
        this.writeln(`${ANSI.green}Mode set to ${arg}${ANSI.reset}`);
      } catch (err) {
        this.writeln(`${ANSI.red}Mode switch failed: ${err instanceof Error ? err.message : String(err)}${ANSI.reset}`);
      }
      this.showPrompt();
      return;
    }
    if (line === "/cancel") {
      await this.options.host.cancel();
      this.showPrompt();
      return;
    }
    if (line === "/reconnect") {
      await this.options.host.reconnect();
      this.showPrompt();
      return;
    }

    const result = this.options.host.submitMessage(line);
    if (!result.accepted) {
      this.writeln(`${ANSI.yellow}[busy] ${result.reason}${ANSI.reset}`);
      this.showPrompt();
      return;
    }
    await result.done;
  }

  private handleHostEvent(event: AcpHostEvent): void {
    switch (event.type) {
      case "record": {
        const providerLabel = PROVIDER_LABELS[event.record.provider] || event.record.provider;
        emitTerminalTitle(`${providerLabel} · ${event.record.title}`);
        break;
      }
      case "status": {
        if (event.status === "connecting" || event.status === "thinking" || event.status === "running") {
          this.reportOsc("working");
        } else if (event.status === "needs_input") {
          this.reportOsc("blocked", "permission");
        } else if (event.status === "error") {
          this.reportOsc("error");
          this.showPrompt();
        } else if (event.status === "ready" || event.status === "stopped") {
          this.reportOsc(event.status === "ready" && this.lastOscState?.startsWith("working") ? "done" : "idle");
          this.showPrompt();
        }
        break;
      }
      case "message": {
        if (event.message.role === "user") {
          // If sent from an attached Webview client, echo it in the terminal.
          this.clearPromptLine();
          this.writeln(`${ANSI.cyan}> ${event.message.text}${ANSI.reset}`);
        } else if (event.message.role === "plan" && event.message.text) {
          this.clearPromptLine();
          this.writeln(`${ANSI.magenta}[plan]${ANSI.reset} ${event.message.text.replace(/\n/g, " | ")}`);
        }
        break;
      }
      case "messageUpdate": {
        if (event.message.role === "assistant" && event.message.toolCalls?.length) {
          this.printToolUpdates(event.message.toolCalls);
        } else if (event.message.role === "plan" && event.message.text) {
          this.clearPromptLine();
          this.writeln(`${ANSI.magenta}[plan]${ANSI.reset} ${event.message.text.replace(/\n/g, " | ")}`);
        }
        break;
      }
      case "messageRemove": {
        if (event.id.startsWith("plan:")) {
          this.clearPromptLine();
          this.writeln(`${ANSI.dim}[plan cleared]${ANSI.reset}`);
        }
        break;
      }
      case "assistantDelta": {
        if (this.activeAssistantId !== event.id) {
          this.activeAssistantId = event.id;
          this.printedTextLen = 0;
          this.printedThinkingHint = false;
          this.lastToolStates.clear();
          this.clearPromptLine();
        }
        if (event.thinking && !this.printedThinkingHint && !event.text) {
          this.printedThinkingHint = true;
          process.stdout.write(`${ANSI.dim}[thinking...]${ANSI.reset}\n`);
        }
        if (event.toolCalls?.length) {
          this.printToolUpdates(event.toolCalls);
        }
        if (event.text.length > this.printedTextLen) {
          const chunk = event.text.slice(this.printedTextLen);
          this.printedTextLen = event.text.length;
          process.stdout.write(chunk);
        }
        break;
      }
      case "assistantDone": {
        if (this.activeAssistantId === event.message.id && event.message.text.length > this.printedTextLen) {
          process.stdout.write(event.message.text.slice(this.printedTextLen));
        }
        if (this.printedTextLen > 0 || event.message.text) {
          process.stdout.write("\n\n");
        }
        this.activeAssistantId = undefined;
        this.printedTextLen = 0;
        this.printedThinkingHint = false;
        this.lastToolStates.clear();
        break;
      }
      case "permissionRequest": {
        this.pendingPermission = event.permission;
        this.clearPromptLine();
        this.writeln(`\n${ANSI.yellow}${ANSI.bold}[Permission Required] ${event.permission.title}${ANSI.reset}`);
        event.permission.options.forEach((opt, i) => {
          this.writeln(`  ${ANSI.yellow}[${i + 1}]${ANSI.reset} ${opt.name} ${ANSI.dim}(${opt.kind})${ANSI.reset}`);
        });
        this.writeln(`  ${ANSI.dim}[0] Cancel${ANSI.reset}`);
        this.showPrompt();
        break;
      }
      case "permissionResolved": {
        if (this.pendingPermission?.requestId === event.requestId) {
          this.pendingPermission = undefined;
          this.clearPromptLine();
          const summary =
            event.outcome.outcome === "selected"
              ? `selected (${event.outcome.optionId})`
              : "cancelled";
          this.writeln(`${ANSI.green}[permission ${summary}]${ANSI.reset}`);
          this.showPrompt();
        }
        break;
      }
      case "error": {
        this.clearPromptLine();
        this.writeln(`${ANSI.red}[error] ${event.message}${ANSI.reset}`);
        break;
      }
    }
  }

  private printToolUpdates(toolCalls: AcpToolCallInfo[]): void {
    for (const tc of toolCalls) {
      const sig = `${tc.status}:${tc.title}`;
      if (this.lastToolStates.get(tc.toolCallId) === sig) {
        continue;
      }
      this.lastToolStates.set(tc.toolCallId, sig);
      const label = tc.title || tc.kind || tc.toolCallId;
      const color =
        tc.status === "completed"
          ? ANSI.green
          : tc.status === "failed"
            ? ANSI.red
            : ANSI.gray;
      this.writeln(`\n${color}[tool:${tc.status}] ${label}${ANSI.reset}`);
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.pasteTimer) {
      clearTimeout(this.pasteTimer);
      this.pasteTimer = undefined;
    }
    this.options.host.off("event", this.onHostEvent);
    this.rl?.close();
    this.rl = undefined;
  }
}
