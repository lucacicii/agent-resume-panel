import * as vscode from "vscode";
import * as path from "node:path";
import { panelHomeFromConfig } from "./config";

export interface AcpWebviewAssetUris {
  marked: string;
  purify: string;
  katexCss: string;
  katexJs: string;
  highlight: string;
  mermaid: string;
  chart: string;
  panzoom: string;
  markdown: string;
  artifacts: string;
  chat: string;
  style: string;
}

export function acpWebviewResourceRoots(extensionUri: vscode.Uri, panelHome = panelHomeFromConfig()): vscode.Uri[] {
  return [
    vscode.Uri.joinPath(extensionUri, "media"),
    vscode.Uri.joinPath(extensionUri, "resources"),
    vscode.Uri.joinPath(extensionUri, "vendor"),
    vscode.Uri.joinPath(extensionUri, "node_modules", "marked"),
    vscode.Uri.joinPath(extensionUri, "node_modules", "dompurify"),
    vscode.Uri.file(path.join(panelHome, "acp", "attachments"))
  ];
}

export function acpWebviewAssetUris(webview: vscode.Webview, extensionUri: vscode.Uri): AcpWebviewAssetUris {
  const uri = (relativePath: string): string =>
    webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, ...relativePath.split("/"))).toString();
  return {
    marked: uri("node_modules/marked/lib/marked.umd.js"),
    purify: uri("node_modules/dompurify/dist/purify.min.js"),
    katexCss: uri("vendor/katex.min.css"),
    katexJs: uri("vendor/katex.min.js"),
    highlight: uri("vendor/highlight.min.js"),
    mermaid: uri("vendor/mermaid.min.js"),
    chart: uri("vendor/chart.umd.min.js"),
    panzoom: uri("vendor/panzoom.min.js"),
    markdown: uri("media/acpMarkdown.js"),
    artifacts: uri("media/acpArtifacts.js"),
    chat: uri("media/acpChat.js"),
    style: uri("media/acpChat.css")
  };
}

export const ACP_WEBVIEW_SCRIPT_ORDER = [
  "marked",
  "purify",
  "katexJs",
  "highlight",
  "mermaid",
  "chart",
  "panzoom",
  "markdown",
  "artifacts",
  "chat"
] as const satisfies ReadonlyArray<keyof AcpWebviewAssetUris>;
