import * as path from "node:path";
import * as vscode from "vscode";
import { t } from "../i18n";
import { runtimeSourceLabel, runtimeStateShortLabel } from "./format";
import type { SessionStatusService } from "./sessionStatusService";
import {
  NOTIFICATION_DELIVERY_KEY,
  normalizeNotificationDelivery,
  resolveNotificationTargets,
  sendSystemNotification
} from "./systemNotification";
import {
  type ActiveSessionEntry,
  type ActiveSessionRuntimeState,
  formatProgressText
} from "./types";

const MAX_TOOLTIP_ENTRIES = 12;

function codiconForState(state: ActiveSessionRuntimeState): string {
  switch (state) {
    case "needs_input":
      return "$(bell-dot)";
    case "error":
      return "$(error)";
    case "working":
      return "$(sync~spin)";
    case "done":
      return "$(check)";
    case "idle":
      return "$(terminal)";
  }
}

export class StatusBarMonitor implements vscode.Disposable {
  private readonly statusBarItem: vscode.StatusBarItem;
  private readonly subscription: vscode.Disposable;
  private readonly previousStates = new Map<string, ActiveSessionRuntimeState>();
  private initialized = false;
  private disposed = false;

  constructor(
    private readonly statusService: SessionStatusService,
    private readonly onRevealEntry: (entry: ActiveSessionEntry) => Promise<void>
  ) {
    this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 45);
    this.statusBarItem.name = t("status.bar.name");
    this.statusBarItem.command = "agentResume.showActiveSessions";

    this.subscription = this.statusService.onDidChange(() => {
      this.refresh();
    });
    this.refresh();
  }

  refresh(): void {
    if (this.disposed) {
      return;
    }
    const entries = this.statusService.getActiveEntries();
    const summary = this.statusService.getSummary();

    this.notifyAttentionTransitions(entries);

    if (summary.totalActive === 0) {
      this.statusBarItem.hide();
      return;
    }

    const parts: string[] = [];
    if (summary.needsInput > 0) {
      parts.push(`$(bell-dot) ${summary.needsInput} ${runtimeStateShortLabel("needs_input")}`);
    }
    if (summary.error > 0) {
      parts.push(`$(error) ${summary.error} ${runtimeStateShortLabel("error")}`);
    }
    if (summary.working > 0) {
      parts.push(`$(sync~spin) ${summary.working} ${runtimeStateShortLabel("working")}`);
    }
    if (summary.done > 0) {
      parts.push(`$(check) ${summary.done} ${runtimeStateShortLabel("done")}`);
    }
    if (parts.length === 0 && summary.idle > 0) {
      parts.push(`$(terminal) ${summary.idle} ${runtimeStateShortLabel("idle")}`);
    }

    this.statusBarItem.text = parts.join(" · ");
    this.statusBarItem.backgroundColor =
      summary.error > 0
        ? new vscode.ThemeColor("statusBarItem.errorBackground")
        : summary.needsInput > 0
          ? new vscode.ThemeColor("statusBarItem.warningBackground")
          : undefined;
    this.statusBarItem.tooltip = this.buildTooltip(entries);
    this.statusBarItem.show();
  }

  async showQuickPick(filterState?: ActiveSessionRuntimeState): Promise<void> {
    const allEntries = this.statusService.getActiveEntries();
    if (allEntries.length === 0) {
      void vscode.window.showInformationMessage(t("status.quickpick.empty"));
      return;
    }

    const filtered = filterState
      ? allEntries.filter((entry) => entry.status.state === filterState)
      : allEntries;
    const entries = filtered.length > 0 ? filtered : allEntries;

    const items = entries.map((entry) => {
      const source = runtimeSourceLabel(entry.source);
      const stateLabel = runtimeStateShortLabel(entry.status.state);
      const progress = formatProgressText(entry.status.progress);
      const projectName = entry.projectPath ? path.basename(entry.projectPath) : undefined;
      const descParts = [
        source,
        progress ? `${stateLabel} (${progress})` : stateLabel,
        projectName
      ].filter(Boolean);
      return {
        label: `${codiconForState(entry.status.state)} ${entry.title}`,
        description: descParts.join(" · "),
        detail: entry.status.detail,
        entry
      };
    });

    const picked = await vscode.window.showQuickPick(items, {
      title: t("status.quickpick.title"),
      placeHolder: t("status.quickpick.placeholder"),
      matchOnDescription: true,
      matchOnDetail: true
    });
    if (picked) {
      await this.onRevealEntry(picked.entry);
    }
  }

  private buildTooltip(entries: readonly ActiveSessionEntry[]): vscode.MarkdownString {
    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = false;
    md.supportThemeIcons = true;
    md.appendMarkdown(`**${t("status.bar.tooltipHeading", entries.length)}**\n\n`);

    const visible = entries.slice(0, MAX_TOOLTIP_ENTRIES);
    for (const entry of visible) {
      const icon = codiconForState(entry.status.state);
      const source = runtimeSourceLabel(entry.source);
      const stateLabel = runtimeStateShortLabel(entry.status.state);
      const progress = formatProgressText(entry.status.progress);
      const project = entry.projectPath ? path.basename(entry.projectPath) : undefined;
      const meta = [
        source,
        progress ? `${stateLabel} (${progress})` : stateLabel,
        project
      ]
        .filter(Boolean)
        .join(" · ");
      const detail = entry.status.detail ? ` — ${entry.status.detail.slice(0, 60)}` : "";
      md.appendMarkdown(`- ${icon} **${escapeMarkdown(entry.title)}** (${escapeMarkdown(meta)})${escapeMarkdown(detail)}\n`);
    }

    if (entries.length > MAX_TOOLTIP_ENTRIES) {
      md.appendMarkdown(`\n_${t("status.bar.tooltipMore", entries.length - MAX_TOOLTIP_ENTRIES)}_\n`);
    }
    md.appendMarkdown(`\n---\n${t("status.bar.tooltipClickHint")}`);
    return md;
  }

  private notifyAttentionTransitions(entries: readonly ActiveSessionEntry[]): void {
    const nextKeys = new Set<string>();
    const delivery = normalizeNotificationDelivery(
      vscode.workspace.getConfiguration("agentResume").get<string>(NOTIFICATION_DELIVERY_KEY, "auto")
    );
    const targets = resolveNotificationTargets(delivery, vscode.window.state.focused);
    for (const entry of entries) {
      nextKeys.add(entry.key);
      const prev = this.previousStates.get(entry.key);
      const current = entry.status.state;
      this.previousStates.set(entry.key, current);

      if (!this.initialized || prev === current) {
        continue;
      }
      if (current !== "needs_input" && current !== "error") {
        continue;
      }
      // Do not toast if the user is already focused on this ACP panel.
      if (entry.status.sourceMeta.source === "acp" && entry.status.sourceMeta.panelVisible) {
        continue;
      }

      const openLabel = t("status.notification.open");
      const detailSuffix = entry.status.detail ? `: ${entry.status.detail.slice(0, 80)}` : "";
      const message =
        current === "needs_input"
          ? t("status.notification.needsInput", entry.title, detailSuffix)
          : t("status.notification.error", entry.title, detailSuffix);

      const showVsCodeNotification = (): void => {
        const promise =
          current === "needs_input"
            ? vscode.window.showWarningMessage(message, openLabel)
            : vscode.window.showErrorMessage(message, openLabel);

        void promise.then((selected) => {
          if (selected === openLabel) {
            void this.onRevealEntry(entry);
          }
        });
      };

      if (targets.system) {
        void sendSystemNotification(message).then((delivered) => {
          // Never drop the alert: fall back to the in-editor toast when the OS
          // notification tool is missing or fails.
          if (!delivered && !targets.vsCode) {
            showVsCodeNotification();
          }
        });
      }
      if (targets.vsCode) {
        showVsCodeNotification();
      }
    }

    for (const key of this.previousStates.keys()) {
      if (!nextKeys.has(key)) {
        this.previousStates.delete(key);
      }
    }
    this.initialized = true;
  }

  dispose(): void {
    this.disposed = true;
    this.subscription.dispose();
    this.statusBarItem.dispose();
    this.previousStates.clear();
  }
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!]/g, "\\$&");
}
