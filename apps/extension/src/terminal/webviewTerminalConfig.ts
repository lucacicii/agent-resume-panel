import * as vscode from "vscode";

export type WebviewTerminalRenderer = "auto" | "webgpu" | "webgl2";

export interface WebviewTerminalConfig {
  fontSize: number;
  fontFamily: string;
  renderer: WebviewTerminalRenderer;
  ligatures: boolean;
  fontHinting: boolean;
  maxScrollbackBytes: number;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

function resolveEffectiveFontSize(customSize: unknown): number {
  if (typeof customSize === "number" && Number.isFinite(customSize) && customSize >= 8 && customSize <= 48) {
    return Math.round(customSize);
  }
  const termSize = vscode.workspace
    .getConfiguration("terminal.integrated")
    .get<number>("fontSize");
  if (typeof termSize === "number" && Number.isFinite(termSize) && termSize >= 8 && termSize <= 48) {
    return Math.round(termSize);
  }
  const editorSize = vscode.workspace.getConfiguration("editor").get<number>("fontSize", 14);
  return clampInt(editorSize, 8, 48, 14);
}

export function readWebviewTerminalConfig(): WebviewTerminalConfig {
  const cfg = vscode.workspace.getConfiguration("agentResume");
  const customFontSize = cfg.get<number>("webviewTerminal.fontSize", 0);
  const fontFamily = cfg.get<string>("webviewTerminal.fontFamily", "").trim();
  const rawRenderer = cfg.get<string>("webviewTerminal.renderer", "auto");
  const renderer: WebviewTerminalRenderer =
    rawRenderer === "webgpu" || rawRenderer === "webgl2" ? rawRenderer : "auto";
  const ligatures = cfg.get<boolean>("webviewTerminal.ligatures", true);
  const fontHinting = cfg.get<boolean>("webviewTerminal.fontHinting", false);
  const maxScrollbackMB = clampInt(cfg.get<number>("webviewTerminal.maxScrollbackMB", 10), 1, 100, 10);

  return {
    fontSize: resolveEffectiveFontSize(customFontSize),
    fontFamily,
    renderer,
    ligatures,
    fontHinting,
    maxScrollbackBytes: maxScrollbackMB * 1024 * 1024
  };
}

export function onDidChangeWebviewTerminalConfig(
  listener: (config: WebviewTerminalConfig, fontFamilyChanged: boolean) => void
): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((event) => {
    const fontFamilyChanged =
      event.affectsConfiguration("agentResume.webviewTerminal.fontFamily") ||
      event.affectsConfiguration("terminal.integrated.fontFamily") ||
      event.affectsConfiguration("editor.fontFamily");
    if (
      fontFamilyChanged ||
      event.affectsConfiguration("agentResume.webviewTerminal") ||
      event.affectsConfiguration("terminal.integrated.fontSize") ||
      event.affectsConfiguration("editor.fontSize")
    ) {
      listener(readWebviewTerminalConfig(), fontFamilyChanged);
    }
  });
}
