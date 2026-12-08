import * as vscode from "vscode";
import { t } from "../i18n";
import { buildInstallHerdrCoreCommand } from "./hcDaemon";
import type { HerdrSessionTracker } from "./herdrSessionTracker";

const HERDR_DOCS_URL =
  "https://github.com/lucacicii/agent-resume-panel/blob/develop/docs/panel/resume-and-targets.md";

export function installHerdrCoreInTerminal(tracker?: HerdrSessionTracker): void {
  const terminal = vscode.window.createTerminal({
    name: t("terminal.nameInstallHerdrCore"),
    location: vscode.TerminalLocation.Panel
  });
  terminal.show();
  terminal.sendText(buildInstallHerdrCoreCommand(), true);

  const refreshBtn = t("action.refreshHerdrConnection");
  void vscode.window
    .showInformationMessage(t("notification.installingHerdrCore"), refreshBtn)
    .then(async (choice) => {
      if (choice === refreshBtn && tracker) {
        const res = await tracker.ensureDaemonReady({ forceStart: true });
        await vscode.commands.executeCommand(
          "setContext",
          "agentResume.herdrAvailable",
          res.available
        );
        if (res.available) {
          void vscode.window.showInformationMessage(t("notification.herdrDaemonStarted"));
        }
      }
    });
}

export async function promptInstallHerdrCore(tracker?: HerdrSessionTracker): Promise<void> {
  const installBtn = t("action.installHerdrCore");
  const learnMoreBtn = t("action.learnMore");
  const choice = await vscode.window.showWarningMessage(
    t("warning.herdrCliNotInstalled"),
    installBtn,
    learnMoreBtn
  );
  if (choice === installBtn) {
    installHerdrCoreInTerminal(tracker);
    return;
  }
  if (choice === learnMoreBtn) {
    await vscode.env.openExternal(vscode.Uri.parse(HERDR_DOCS_URL));
  }
}

export async function promptStartHerdrDaemon(tracker?: HerdrSessionTracker): Promise<void> {
  const startBtn = t("action.startHerdrDaemon");
  const choice = await vscode.window.showWarningMessage(t("warning.herdrDaemonOffline"), startBtn);
  if (choice === startBtn) {
    await vscode.commands.executeCommand("agentResume.startHerdrDaemon");
    void tracker;
  }
}
