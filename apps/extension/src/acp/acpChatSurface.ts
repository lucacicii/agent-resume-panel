import type * as vscode from "vscode";
import type { AcpChatMessage, AcpImageAttachment } from "./types";

export type AcpWebviewImageAttachment = AcpImageAttachment & { previewUrl: string };

export type AcpWebviewChatMessage = Omit<AcpChatMessage, "images"> & {
  images?: AcpWebviewImageAttachment[];
};

export interface AcpChatHostSurface {
  readonly kind: "panel" | "webviewTab";
  readonly webview: vscode.Webview;
  readonly active: boolean;
  readonly viewColumn?: vscode.ViewColumn;
  postMessage(payload: unknown): Thenable<boolean>;
  reveal(): void;
  setTitle(title: string): void;
  onDidReceiveMessage(listener: (message: unknown) => void): vscode.Disposable;
  onDidChangeActive(listener: (active: boolean) => void): vscode.Disposable;
  onDidDispose(listener: () => void): vscode.Disposable;
}

export interface AcpChatTabController {
  reveal(): void;
  dispose(): void;
  refreshLocalizedUi(): void;
  refreshExternalStore(): Promise<void>;
  insertNoteReference(text: string): Promise<boolean>;
  readonly noteDeliveryInfo: {
    id: string;
    title: string;
    provider: string;
    projectPath: string;
  };
}

export interface AcpWebviewTabRequest {
  chatId: string;
  title: string;
  shortTitle: string;
  projectPath: string;
  pinned?: boolean;
  variant?: "long-chat";
  create(surface: AcpChatHostSurface): AcpChatTabController;
}
