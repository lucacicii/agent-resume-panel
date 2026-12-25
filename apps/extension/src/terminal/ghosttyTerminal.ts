import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import * as vscode from "vscode";
import { findHcBinary } from "../herdr/hcDaemon";
import { AgentSession } from "../history";
import { t } from "../i18n";
import { buildResumeCommand } from "./commandBuilder";
import { repairOmpSessionBeforeResume } from "./ompSessionRepair";

export async function openProjectInGhostty(projectPath: string): Promise<void> {
  const config = vscode.workspace.getConfiguration("agentResume");
  const ghosttyExecutable = config.get<string>("ghosttyExecutable", "Ghostty");

  try {
    await launchGhosttyShell(ghosttyExecutable, projectPath);
  } catch (error) {
    vscode.window.showErrorMessage(t("error.failedOpenGhostty", formatError(error)));
  }
}

export async function openInGhostty(session: AgentSession): Promise<void> {
  await repairOmpSessionBeforeResume(session);
  await launchGhosttyCommand(buildResumeCommand(session), session.projectPath);
}

export async function openHerdrInGhostty(address: string, cwd?: string): Promise<boolean> {
  const hcBinary = findHcBinary() ?? "hc";
  const command = `${shellQuote(hcBinary)} attach --history 1000 ${shellQuote(address)}`;
  const workingDirectory = cwd && existsSync(cwd) ? cwd : homedir();
  return launchGhosttyCommand(command, workingDirectory);
}

async function launchGhosttyCommand(command: string, cwd: string): Promise<boolean> {
  const config = vscode.workspace.getConfiguration("agentResume");
  const ghosttyExecutable = config.get<string>("ghosttyExecutable", "Ghostty");
  const launchMode = config.get<string>("ghosttyLaunchMode", "executeCommand");
  const autoPasteDelayMs = config.get<number>("ghosttyAutoPasteDelayMs", 900);
  const shell = process.env.SHELL || "/bin/zsh";

  try {
    if (launchMode === "executeCommand") {
      if (process.platform === "darwin") {
        await launchMacGhosttyApp(ghosttyExecutable, cwd, shell, command);
        return true;
      }

      await launchGhosttyCli(ghosttyExecutable, cwd, shell, command);
      return true;
    }

    if (launchMode === "copyCommand" || process.platform !== "darwin") {
      await vscode.env.clipboard.writeText(command);
      await launchGhosttyShell(ghosttyExecutable, cwd);
      vscode.window.showInformationMessage(t("notification.ghosttyOpenedCopyPaste"));
      return true;
    }

    await vscode.env.clipboard.writeText(command);
    await launchGhosttyShell(ghosttyExecutable, cwd);
  } catch (error) {
    vscode.window.showErrorMessage(t("error.failedOpenGhostty", formatError(error)));
    return false;
  }

  try {
    await pasteClipboardAndSubmit(ghosttyExecutable, autoPasteDelayMs);
  } catch (error) {
    vscode.window.showErrorMessage(t("notification.ghosttyAutoPasteFailed", formatError(error)));
  }
  return true;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function launchGhosttyShell(appOrExecutable: string, cwd: string): Promise<void> {
  if (process.platform === "darwin") {
    await runDetached("open", ["-na", appOrExecutable, "--args", `--working-directory=${cwd}`]);
    return;
  }

  await runDetached(appOrExecutable, [`--working-directory=${cwd}`]);
}

async function launchMacGhosttyApp(
  appName: string,
  cwd: string,
  shell: string,
  command: string
): Promise<void> {
  try {
    await runDetached("open", [
      "-na",
      appName,
      "--args",
      `--working-directory=${cwd}`,
      "-e",
      shell,
      "-lc",
      command
    ]);
  } catch (openError) {
    const cliCandidate = appName === "Ghostty" ? "ghostty" : appName;
    try {
      await launchGhosttyCli(cliCandidate, cwd, shell, command);
    } catch {
      throw openError;
    }
  }
}

async function launchGhosttyCli(
  executable: string,
  cwd: string,
  shell: string,
  command: string
): Promise<void> {
  await runDetached(executable, [`--working-directory=${cwd}`, "-e", shell, "-lc", command]);
}

async function pasteClipboardAndSubmit(appName: string, delayMs: number): Promise<void> {
  const normalizedAppName = appName.endsWith(".app") ? appName.slice(0, -4) : appName;
  const delaySeconds = Math.max(0, delayMs) / 1000;

  await runCommand("osascript", [
    "-e",
    `tell application ${appleScriptString(normalizedAppName)} to activate`,
    "-e",
    `delay ${delaySeconds}`,
    "-e",
    "tell application \"System Events\"",
    "-e",
    "keystroke \"v\" using command down",
    "-e",
    "key code 36",
    "-e",
    "end tell"
  ]);
}

function runDetached(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore"
    });

    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

function runCommand(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: "ignore"
    });

    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${command} exited with code ${code}`));
      }
    });
  });
}

function appleScriptString(value: string): string {
  return JSON.stringify(value);
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
