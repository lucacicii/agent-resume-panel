import * as crypto from "node:crypto";
import * as vscode from "vscode";
import { t } from "../i18n";

const VIEW_TYPE = "agentResume.support";
const KO_FI_URL = "https://ko-fi.com/lucacicii";

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;"
};

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);
}

let supportPanel: vscode.WebviewPanel | undefined;

export function openSupportPanel(context: vscode.ExtensionContext): void {
  const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One;

  if (supportPanel) {
    supportPanel.reveal(column);
    return;
  }

  const extensionUri = context.extensionUri;
  const panel = vscode.window.createWebviewPanel(VIEW_TYPE, t("panel.supportTitle"), column, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [vscode.Uri.joinPath(extensionUri, "media")]
  });
  panel.iconPath = vscode.Uri.joinPath(extensionUri, "resources", "agent-resume.svg");
  panel.webview.html = buildSupportHtml(panel.webview, extensionUri);

  panel.webview.onDidReceiveMessage((message: unknown) => {
    if (!message || typeof message !== "object") {
      return;
    }
    const data = message as { type?: unknown; url?: unknown };
    if (data.type === "openExternal" && data.url === KO_FI_URL) {
      void vscode.env.openExternal(vscode.Uri.parse(KO_FI_URL));
    }
  });

  panel.onDidDispose(() => {
    if (supportPanel === panel) {
      supportPanel = undefined;
    }
  });
  supportPanel = panel;
}

function buildSupportHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const nonce = crypto.randomBytes(16).toString("base64url");
  const qrUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "media", "wechat-tip.jpg")
  );
  const language = vscode.env.language;
  const htmlLang = language.startsWith("zh") ? "zh-CN" : language.startsWith("ja") ? "ja" : "en";
  const title = escapeHtml(t("panel.supportTitle"));
  const intro = escapeHtml(t("webview.support.intro"));
  const koFiLabel = escapeHtml(t("webview.support.koFiButton"));
  const wechatTitle = escapeHtml(t("webview.support.wechatTitle"));
  const wechatHint = escapeHtml(t("webview.support.wechatHint"));

  return `<!DOCTYPE html>
<html lang="${htmlLang}">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <style nonce="${nonce}">
    :root { color-scheme: light dark; }
    body {
      margin: 0;
      padding: 32px 20px;
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
    }
    .support { max-width: 520px; margin: 0 auto; }
    h1 { margin: 0 0 12px; font-size: 1.5rem; font-weight: 600; }
    .support-intro {
      margin: 0 0 24px;
      color: var(--vscode-descriptionForeground);
      line-height: 1.5;
    }
    .support-card {
      margin-bottom: 16px;
      padding: 20px;
      border: 1px solid var(--vscode-widget-border, rgba(128, 128, 128, 0.3));
      border-radius: 8px;
      text-align: center;
    }
    h2 { margin: 0 0 12px; font-size: 1.05rem; font-weight: 600; }
    .support-btn {
      padding: 9px 18px;
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 4px;
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      font: inherit;
      cursor: pointer;
    }
    .support-btn:hover { background: var(--vscode-button-hoverBackground); }
    .support-btn:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
    .support img {
      display: block;
      width: min(240px, 100%);
      height: auto;
      margin: 0 auto 10px;
      border-radius: 6px;
      background: #fff;
    }
    .support-hint { margin: 0; color: var(--vscode-descriptionForeground); font-size: 0.9em; }
  </style>
</head>
<body>
  <main class="support">
    <h1>${title}</h1>
    <p class="support-intro">${intro}</p>
    <section class="support-card">
      <button id="support-kofi" class="support-btn" type="button">${koFiLabel}</button>
    </section>
    <section class="support-card">
      <h2>${wechatTitle}</h2>
      <img src="${qrUri}" alt="${wechatTitle}" width="240">
      <p class="support-hint">${wechatHint}</p>
    </section>
  </main>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    document.getElementById("support-kofi")?.addEventListener("click", () => {
      vscode.postMessage({ type: "openExternal", url: ${JSON.stringify(KO_FI_URL)} });
    });
  </script>
</body>
</html>`;
}
