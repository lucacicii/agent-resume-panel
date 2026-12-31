import * as vscode from "vscode";
import type { PipelineWatcher } from "../dispatch/pipelineWatcher";
import type { AcpStatusTracker } from "../status/acpStatusTracker";
import {
  editorWebviewTerminalHost,
  terminalPanelViewProvider
} from "../terminal/terminalPanelView";
import { terminalLocationSetting } from "../terminal/terminalLocation";
import { AcpChatPanel } from "./acpChatPanel";
import type { AcpChatTabController } from "./acpChatSurface";
import { acpChatLocationSetting } from "./config";
import { AcpSessionRecord } from "./types";

let activeAcpChatManager: AcpChatManager | undefined;

export interface AcpNoteTarget {
  id: string;
  label: string;
  provider: string;
  projectPath: string;
  insertText(text: string): Promise<boolean>;
}

export function listOpenAcpChatNoteTargets(): AcpNoteTarget[] {
  return activeAcpChatManager ? activeAcpChatManager.listNoteTargets() : [];
}

export class AcpChatManager {
  private readonly panels = new Map<string, AcpChatTabController>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly reloadTree: () => Promise<void>,
    private readonly statusTracker?: AcpStatusTracker,
    private readonly pipelineWatcher?: PipelineWatcher
  ) {
    activeAcpChatManager = this;
  }

  open(record: AcpSessionRecord, options?: { initialPrompt?: string }): void {
    const existing = this.panels.get(record.id);
    if (existing) {
      existing.reveal();
      return;
    }

    const onDispose = (): void => {
      this.panels.delete(record.id);
    };

    if (acpChatLocationSetting() === "webviewTab") {
      const target = terminalLocationSetting() === "panel"
        ? terminalPanelViewProvider
        : editorWebviewTerminalHost;
      const isLongChat = record.source === "long-chat";
      target.openAcpTab({
        chatId: record.id,
        title: isLongChat ? "Long Chat" : `ACP: ${record.title}`,
        shortTitle: isLongChat ? "Long Chat" : record.title,
        projectPath: record.projectPath,
        ...(isLongChat ? { pinned: true, variant: "long-chat" as const } : {}),
        create: (surface) => {
          const panel = new AcpChatPanel(
            this.context,
            record,
            this.reloadTree,
            onDispose,
            {
              ...options,
              statusTracker: this.statusTracker,
              pipelineWatcher: this.pipelineWatcher,
              surface
            }
          );
          this.panels.set(record.id, panel);
          return panel;
        }
      });
      return;
    }

    const panel = new AcpChatPanel(
      this.context,
      record,
      this.reloadTree,
      onDispose,
      { ...options, statusTracker: this.statusTracker, pipelineWatcher: this.pipelineWatcher }
    );
    this.panels.set(record.id, panel);
    if (record.source === "long-chat") {
      void vscode.commands.executeCommand("workbench.action.pinEditor");
    }
  }

  restore(panel: vscode.WebviewPanel, record: AcpSessionRecord): void {
    if (this.panels.has(record.id)) {
      panel.dispose();
      return;
    }

    const chatPanel = new AcpChatPanel(
      this.context,
      record,
      this.reloadTree,
      () => {
        this.panels.delete(record.id);
      },
      { existingPanel: panel, statusTracker: this.statusTracker, pipelineWatcher: this.pipelineWatcher }
    );
    this.panels.set(record.id, chatPanel);
  }

  hasPanel(id: string): boolean {
    return this.panels.has(id);
  }

  insertDraft(id: string, text: string): Promise<boolean> {
    const panel = this.panels.get(id);
    return panel ? panel.insertNoteReference(text) : Promise.resolve(false);
  }

  listNoteTargets(): AcpNoteTarget[] {
    return [...this.panels.values()].map((panel) => {
      const info = panel.noteDeliveryInfo;
      return {
        id: `acp:${info.id}`,
        label: info.title,
        provider: info.provider,
        projectPath: info.projectPath,
        insertText: (text: string) => panel.insertNoteReference(text)
      };
    });
  }

  revealPanel(id: string): boolean {
    const existing = this.panels.get(id);
    if (!existing) {
      return false;
    }
    existing.reveal();
    return true;
  }

  refreshAllPanels(): void {
    for (const panel of this.panels.values()) {
      panel.refreshLocalizedUi();
    }
  }

  async refreshExternalStore(): Promise<void> {
    await Promise.allSettled([...this.panels.values()].map((panel) => panel.refreshExternalStore()));
  }

  dispose(): void {
    for (const panel of this.panels.values()) {
      panel.dispose();
    }
    this.panels.clear();
    if (activeAcpChatManager === this) {
      activeAcpChatManager = undefined;
    }
  }
}

export async function refreshAcpChatPanels(): Promise<void> {
  activeAcpChatManager?.refreshAllPanels();
}
