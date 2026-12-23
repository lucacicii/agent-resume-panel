import * as vscode from "vscode";
import { t } from "../i18n";
import { buildInstallHerdrCoreCommand, findHcBinary } from "./hcDaemon";
import { terminalLocation } from "../terminal/terminalLocation";
import type { HerdrSessionTracker } from "./herdrSessionTracker";

const HERDR_BRIDGE_EXTENSION_IDS = ["lucacicii.herdr-core-bridge", "lucacicii.herdr-bridge"] as const;
const HERDR_BRIDGE_PRIMARY_ID = "lucacicii.herdr-core-bridge";
const HERDR_BRIDGE_RECOMMENDED_KEY = "agentResume.herdrBridgeRecommended.v1";
const HERDR_BRIDGE_DOCS_URL = "https://github.com/lucacicii/herdr-bridge#readme";
const HERDR_BRIDGE_MARKETPLACE_URL =
  "https://marketplace.visualstudio.com/items?itemName=lucacicii.herdr-core-bridge";

let recommendInFlight = false;

export type HerdrRecommendationAction = "installCore" | "installBridge" | "learnMore";

export interface HerdrInstallStatus {
  missingCore: boolean;
  missingBridge: boolean;
}

export function getHerdrInstallStatus(): HerdrInstallStatus | undefined {
  const config = vscode.workspace.getConfiguration("agentResume");
  if (!config.get<boolean>("herdrEnabled", true)) {
    return undefined;
  }
  if (config.get<string>("herdrSocketPath", "").trim()) {
    return undefined;
  }
  const missingCore = !findHcBinary();
  const missingBridge = !isHerdrBridgeInstalled();
  if (!missingCore && !missingBridge) {
    return undefined;
  }
  return { missingCore, missingBridge };
}

export async function runHerdrRecommendationAction(
  action: HerdrRecommendationAction,
  tracker?: HerdrSessionTracker
): Promise<void> {
  if (action === "installCore") {
    installHerdrCoreInTerminal(tracker);
    return;
  }
  if (action === "installBridge") {
    try {
      await vscode.commands.executeCommand(
        "workbench.extensions.installExtension",
        HERDR_BRIDGE_PRIMARY_ID
      );
      await tracker?.reattachBridge();
    } catch {
      await vscode.env.openExternal(vscode.Uri.parse(HERDR_BRIDGE_MARKETPLACE_URL));
    }
    return;
  }
  await vscode.env.openExternal(vscode.Uri.parse(HERDR_BRIDGE_DOCS_URL));
}

export function isHerdrBridgeInstalled(): boolean {
  return HERDR_BRIDGE_EXTENSION_IDS.some((id) => Boolean(vscode.extensions.getExtension(id)));
}

export function installHerdrCoreInTerminal(tracker?: HerdrSessionTracker): void {
  const terminal = vscode.window.createTerminal({
    name: t("terminal.nameInstallHerdrCore"),
    location: terminalLocation()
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
    await vscode.env.openExternal(vscode.Uri.parse(HERDR_BRIDGE_DOCS_URL));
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

/**
 * First-time soft recommendation for the companion Herdr Core Bridge extension once
 * the user actually launches or resumes a session in local herdr-core (hc).
 */
export async function maybeRecommendHerdrBridge(
  context?: vscode.ExtensionContext,
  tracker?: HerdrSessionTracker
): Promise<void> {
  if (!context || recommendInFlight) {
    return;
  }
  if (context.globalState.get<boolean>(HERDR_BRIDGE_RECOMMENDED_KEY)) {
    return;
  }
  if (isHerdrBridgeInstalled()) {
    await context.globalState.update(HERDR_BRIDGE_RECOMMENDED_KEY, true);
    return;
  }
  if (!tracker?.isDaemonAvailable() && !tracker?.isHerdrCliInstalled()) {
    return;
  }

  recommendInFlight = true;
  try {
    await context.globalState.update(HERDR_BRIDGE_RECOMMENDED_KEY, true);

    const installBtn = t("action.installHerdrBridge");
    const learnMoreBtn = t("action.learnMore");
    const dismissBtn = t("action.dontShowAgain");
    const choice = await vscode.window.showInformationMessage(
      t("notification.recommendHerdrBridge"),
      installBtn,
      learnMoreBtn,
      dismissBtn
    );

    if (choice === installBtn) {
      try {
        await vscode.commands.executeCommand(
          "workbench.extensions.installExtension",
          HERDR_BRIDGE_PRIMARY_ID
        );
        await tracker?.reattachBridge();
      } catch {
        await vscode.env.openExternal(vscode.Uri.parse(HERDR_BRIDGE_MARKETPLACE_URL));
      }
      return;
    }

    if (choice === learnMoreBtn) {
      await vscode.env.openExternal(vscode.Uri.parse(HERDR_BRIDGE_DOCS_URL));
    }
  } finally {
    recommendInFlight = false;
  }
}
