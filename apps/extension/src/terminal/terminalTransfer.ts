import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import {
  editorWebviewTerminalHost,
  terminalPanelViewProvider,
  type OpenLocalTerminalBehavior,
  type TransferredLocalTab,
  type TransferredTerminalLocation,
  type TransferredTerminalTab
} from "./terminalPanelView";
import {
  getHerdrSessionTracker,
  openBuiltInHerdrTerminalFallback
} from "./herdrTerminal";
import { insertTerminalText } from "./terminalInput";
import { isCurrentWorkspace } from "./pendingResume";
import type { HerdrSessionTracker } from "../herdr/herdrSessionTracker";

const pendingTransferKey = "agentResume.pendingTerminalTransfer";
const transferTtlMs = 60 * 1000;
const ackTtlMs = 60 * 1000;
const ackPollMs = 100;
const handoffWaitMs = 2000;
const handoffPollMs = 50;
const ackFileName = "terminal-transfer-ack";
const claimPrefix = "claimed:";
const closedPrefix = "closed:";

export interface PendingTerminalTransfer {
  id: string;
  createdAt: number;
  workspacePath: string;
  projectKey: string;
  sourceWindowId: string;
  panel: TransferredTerminalTab[];
  editorBeside: TransferredTerminalTab[];
}

function currentWindowId(): string {
  return `${vscode.env.sessionId}:${process.pid}`;
}

export async function storePendingTerminalTransfer(
  context: vscode.ExtensionContext,
  workspacePath: string,
  projectKey?: string
): Promise<PendingTerminalTransfer | undefined> {
  const selectedProjectKey = typeof projectKey === "string" ? projectKey.trim() : "";
  if (!selectedProjectKey) {
    return undefined;
  }
  const panel = terminalPanelViewProvider
    .snapshotTransferredTabs()
    .filter((tab) => tab.projectKey === selectedProjectKey);
  const editorBeside = editorWebviewTerminalHost
    .snapshotTransferredTabs()
    .filter((tab) => tab.projectKey === selectedProjectKey);
  if (panel.length === 0 && editorBeside.length === 0) {
    return undefined;
  }
  const pending: PendingTerminalTransfer = {
    id: randomUUID(),
    createdAt: Date.now(),
    workspacePath,
    projectKey: selectedProjectKey,
    sourceWindowId: currentWindowId(),
    panel,
    editorBeside
  };
  await context.globalState.update(pendingTransferKey, pending);
  return pending;
}

export async function discardPendingTerminalTransfer(
  context: vscode.ExtensionContext,
  transferId: string
): Promise<void> {
  const stored = context.globalState.get<PendingTerminalTransfer>(pendingTransferKey);
  if (stored?.id === transferId) {
    await context.globalState.update(pendingTransferKey, undefined);
  }
}

export function watchTerminalTransferAck(
  context: vscode.ExtensionContext,
  pending: PendingTerminalTransfer
): vscode.Disposable {
  const ackPath = path.join(context.globalStorageUri.fsPath, ackFileName);
  const claimValue = `${claimPrefix}${pending.id}`;
  const closedValue = `${closedPrefix}${pending.id}`;
  const deadline = Date.now() + ackTtlMs;
  let stopped = false;
  let polling = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stop = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const poll = async (): Promise<void> => {
    if (stopped || polling) {
      return;
    }
    if (Date.now() > deadline) {
      stop();
      return;
    }
    polling = true;
    try {
      const observed = (await fs.promises.readFile(ackPath, "utf8")).trim();
      if (stopped || observed !== claimValue) {
        return;
      }
      stop();
      await Promise.all([
        terminalPanelViewProvider.closeTransferredTabs(pending.panel),
        editorWebviewTerminalHost.closeTransferredTabs(pending.editorBeside)
      ]);
      await fs.promises.writeFile(ackPath, closedValue, "utf8");
    } catch {
      // No ack yet, or the file is being written concurrently.
    } finally {
      polling = false;
    }
  };

  const disposable = new vscode.Disposable(stop);
  context.subscriptions.push(disposable);
  timer = setInterval(() => {
    void poll();
  }, ackPollMs);
  void poll();
  return disposable;
}

export function hasPendingTerminalTransferForWindow(
  context: vscode.ExtensionContext
): boolean {
  const pending = context.globalState.get<PendingTerminalTransfer>(pendingTransferKey);
  if (
    !pending ||
    typeof pending.workspacePath !== "string" ||
    typeof pending.sourceWindowId !== "string" ||
    typeof pending.projectKey !== "string" ||
    !pending.projectKey
  ) {
    return false;
  }
  if (Date.now() - pending.createdAt > transferTtlMs) {
    return false;
  }
  if (pending.sourceWindowId === currentWindowId()) {
    return false;
  }
  return isCurrentWorkspace(pending.workspacePath);
}

export async function consumePendingTerminalTransfer(
  context: vscode.ExtensionContext
): Promise<void> {
  const pending = context.globalState.get<PendingTerminalTransfer>(pendingTransferKey);
  if (!pending) {
    return;
  }
  if (
    typeof pending.sourceWindowId !== "string" ||
    typeof pending.projectKey !== "string" ||
    !pending.projectKey
  ) {
    await context.globalState.update(pendingTransferKey, undefined);
    return;
  }
  if (Date.now() - pending.createdAt > transferTtlMs) {
    await context.globalState.update(pendingTransferKey, undefined);
    return;
  }
  if (pending.sourceWindowId === currentWindowId()) {
    return;
  }
  if (!isCurrentWorkspace(pending.workspacePath)) {
    return;
  }
  const panelTabs = Array.isArray(pending.panel) ? pending.panel : [];
  const editorTabs = Array.isArray(pending.editorBeside) ? pending.editorBeside : [];
  if (
    !getHerdrSessionTracker() &&
    [...panelTabs, ...editorTabs].some((tab) => tab.kind === "herdr")
  ) {
    return;
  }

  const ackPath = path.join(context.globalStorageUri.fsPath, ackFileName);
  const claimValue = `${claimPrefix}${pending.id}`;
  const closedValue = `${closedPrefix}${pending.id}`;
  try {
    await fs.promises.mkdir(path.dirname(ackPath), { recursive: true });
    await fs.promises.writeFile(ackPath, claimValue, "utf8");
  } catch (error) {
    console.error("[agent-resume] Failed to claim terminal tab transfer:", error);
    return;
  }
  await waitForTransferClosed(ackPath, closedValue);
  const clearing = context.globalState.update(pendingTransferKey, undefined);
  try {
    restorePendingTerminalTransfer(pending);
  } catch (error) {
    console.error("[agent-resume] Failed to restore transferred terminal tabs:", error);
  }
  await clearing;
  await fs.promises.rm(ackPath, { force: true }).catch(() => undefined);
}

async function waitForTransferClosed(ackPath: string, closedValue: string): Promise<void> {
  const deadline = Date.now() + handoffWaitMs;
  while (Date.now() < deadline) {
    try {
      if ((await fs.promises.readFile(ackPath, "utf8")).trim() === closedValue) {
        return;
      }
    } catch {
      // Claim not acknowledged yet.
    }
    await new Promise<void>((resolve) => setTimeout(resolve, handoffPollMs));
  }
}

function restorePendingTerminalTransfer(pending: PendingTerminalTransfer): void {
  const tracker = getHerdrSessionTracker();
  const panelTabs = Array.isArray(pending.panel) ? pending.panel : [];
  const editorTabs = Array.isArray(pending.editorBeside) ? pending.editorBeside : [];
  let restoredPanel = 0;
  let restoredEditor = 0;
  for (const tab of panelTabs) {
    if (restoreTransferredTab(tab, "panel", tracker)) {
      restoredPanel += 1;
    }
  }
  for (const tab of editorTabs) {
    if (restoreTransferredTab(tab, "editorBeside", tracker)) {
      restoredEditor += 1;
    }
  }
  if (restoredEditor > 0) {
    editorWebviewTerminalHost.showTransferredTabsSurface();
  }
  if (restoredPanel > 0) {
    terminalPanelViewProvider.showTransferredTabsSurface();
  }
}

function restoreTransferredTab(
  tab: TransferredTerminalTab,
  location: TransferredTerminalLocation,
  tracker: HerdrSessionTracker | undefined
): boolean {
  if (tab.kind === "herdr") {
    if (!tracker) {
      console.warn(
        `[agent-resume] Skipping transferred Herdr tab ${tab.address}: session tracker unavailable`
      );
      return false;
    }
    const fallback = (): void => {
      openBuiltInHerdrTerminalFallback(tracker, tab.address, tab.title, location);
    };
    if (location === "panel") {
      terminalPanelViewProvider.openHerdr(
        tracker,
        tab.address,
        tab.title,
        fallback,
        tab.active,
        false,
        true
      );
    } else {
      editorWebviewTerminalHost.openHerdr(
        tracker,
        tab.address,
        tab.title,
        fallback,
        tab.active,
        false,
        true
      );
    }
    return true;
  }

  const behavior: OpenLocalTerminalBehavior = {
    activate: tab.active,
    revealSurface: false,
    preserveFocus: true
  };
  const options = {
    key: tab.key,
    title: tab.title,
    cwd: tab.cwd,
    command: tab.command,
    initialText: tab.initialText,
    provider: tab.provider,
    projectPath: tab.projectPath,
    onFallbackToNative: () => openLocalNativeFallback(tab, location)
  };
  if (location === "panel") {
    terminalPanelViewProvider.openLocal(options, behavior);
  } else {
    editorWebviewTerminalHost.openLocal(options, behavior);
  }
  return true;
}

function openLocalNativeFallback(
  tab: TransferredLocalTab,
  location: TransferredTerminalLocation
): void {
  const terminal = vscode.window.createTerminal({
    name: tab.title,
    cwd: tab.cwd,
    location:
      location === "panel"
        ? vscode.TerminalLocation.Panel
        : { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    isTransient: false
  });
  terminal.show();
  if (tab.command) {
    terminal.sendText(tab.command, true);
  }
  if (tab.initialText) {
    const initialText = tab.initialText;
    setTimeout(() => {
      void insertTerminalText(terminal, initialText);
    }, 1000);
  }
}

