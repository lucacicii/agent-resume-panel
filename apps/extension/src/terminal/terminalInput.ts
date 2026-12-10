import * as vscode from "vscode";

const CLIPBOARD_SETTLE_MS = 40;
let clipboardQueue: Promise<unknown> = Promise.resolve();

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Serializes clipboard read/write pairs so concurrent deliveries cannot swap text. */
export function withClipboard<T>(task: () => Promise<T>): Promise<T> {
  const run = clipboardQueue.then(task, task);
  clipboardQueue = run.catch(() => undefined);
  return run;
}

/**
 * Inserts text into a terminal's input through VS Code's paste command.
 * The command honors the terminal's bracketed-paste mode and never submits.
 */
export async function insertTerminalText(
  terminal: vscode.Terminal,
  text: string
): Promise<boolean> {
  if (!text || terminal.exitStatus !== undefined) {
    return false;
  }
  return withClipboard(async () => {
    const previous = await vscode.env.clipboard.readText();
    try {
      terminal.show(false);
      await delay(CLIPBOARD_SETTLE_MS);
      await vscode.env.clipboard.writeText(text);
      await vscode.commands.executeCommand("workbench.action.terminal.paste");
      return true;
    } catch {
      return false;
    } finally {
      await delay(CLIPBOARD_SETTLE_MS);
      await vscode.env.clipboard.writeText(previous);
    }
  });
}

/** Reads the visible selection of a native VS Code terminal through the clipboard. */
export async function readTerminalText(
  terminal: vscode.Terminal
): Promise<string | undefined> {
  if (terminal.exitStatus !== undefined) {
    return undefined;
  }
  return withClipboard(async () => {
    const previous = await vscode.env.clipboard.readText();
    try {
      terminal.show(false);
      await delay(CLIPBOARD_SETTLE_MS);
      await vscode.env.clipboard.writeText("");
      await vscode.commands.executeCommand("workbench.action.terminal.copySelection");
      let text = await vscode.env.clipboard.readText();
      if (!text) {
        await delay(CLIPBOARD_SETTLE_MS * 2);
        text = await vscode.env.clipboard.readText();
      }
      return text || undefined;
    } catch {
      return undefined;
    } finally {
      await vscode.env.clipboard.writeText(previous);
    }
  });
}
