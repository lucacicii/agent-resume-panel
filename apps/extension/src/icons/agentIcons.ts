import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { providerRegistry } from "@agent-resume/core/extension";
import { AcpAgentProvider } from "../acp/types";
import { AgentProvider } from "../history/types";

export type AgentUriIconPath = vscode.Uri | { light: vscode.Uri; dark: vscode.Uri };
export type AgentIconPath = AgentUriIconPath | vscode.ThemeIcon;

type ResolvedProvider = Exclude<AgentProvider, "chat"> | "chat";

/** Resolve the official SVG/PNG icon path (light/dark aware for monochrome SVGs) for a provider. */
export function agentUriIconPath(
  extensionUri: vscode.Uri,
  provider: AgentProvider,
  acpProvider?: AcpAgentProvider
): AgentUriIconPath | undefined {
  const effective: ResolvedProvider = provider === "chat" && acpProvider ? acpProvider : provider;
  if (effective === "chat") {
    return undefined;
  }
  const plugin = providerRegistry.get(effective);
  if (!plugin) {
    return undefined;
  }
  const icon = plugin.manifest.icon;
  if (plugin.source === "external" && plugin.externalSourcePath) {
    const assetsDir = path.join(plugin.dir ?? path.dirname(plugin.externalSourcePath), "assets");
    if (icon.kind === "themed") {
      return {
        light: vscode.Uri.file(path.join(assetsDir, "light", icon.file)),
        dark: vscode.Uri.file(path.join(assetsDir, "dark", icon.file))
      };
    }
    const filePath = path.join(assetsDir, icon.file);
    return fs.existsSync(filePath) ? vscode.Uri.file(filePath) : undefined;
  }
  if (icon.kind === "themed") {
    return {
      light: vscode.Uri.joinPath(extensionUri, "resources", "agents", "light", icon.file),
      dark: vscode.Uri.joinPath(extensionUri, "resources", "agents", "dark", icon.file)
    };
  }
  return vscode.Uri.joinPath(extensionUri, "resources", "agents", icon.file);
}

/** Resolve an official SVG icon when extensionUri is available, falling back to a VS Code ThemeIcon. */
export function agentIconPath(
  extensionUri: vscode.Uri | undefined,
  provider: AgentProvider,
  acpProvider?: AcpAgentProvider
): AgentIconPath {
  if (extensionUri) {
    const uriIcon = agentUriIconPath(extensionUri, provider, acpProvider);
    if (uriIcon) {
      return uriIcon;
    }
  }
  return new vscode.ThemeIcon(fallbackProviderCodicon(provider));
}

export function fallbackProviderCodicon(provider: AgentProvider): string {
  return providerRegistry.get(provider)?.manifest.icon.codicon ?? "comment-discussion";
}

export type WebviewAgentIconEntry = string | { light: string; dark: string };

/** Build webview-safe official icon URIs for all integrated agent providers. */
export function buildWebviewAgentIconMap(
  webview: vscode.Webview,
  extensionUri: vscode.Uri
): Record<string, WebviewAgentIconEntry> {
  const map: Record<string, WebviewAgentIconEntry> = {};

  for (const plugin of providerRegistry.all()) {
    const id = plugin.manifest.id;
    if (id === "chat") {
      continue;
    }
    const icon = plugin.manifest.icon;
    if (plugin.source === "external" && plugin.externalSourcePath) {
      const assetsDir = path.join(plugin.dir ?? path.dirname(plugin.externalSourcePath), "assets");
      if (icon.kind === "themed") {
        const light = iconDataUri(path.join(assetsDir, "light", icon.file));
        const dark = iconDataUri(path.join(assetsDir, "dark", icon.file));
        if (light && dark) map[id] = { light, dark };
      } else {
        const uri = iconDataUri(path.join(assetsDir, icon.file));
        if (uri) map[id] = uri;
      }
      continue;
    }
    if (icon.kind === "themed") {
      map[id] = {
        light: webview
          .asWebviewUri(vscode.Uri.joinPath(extensionUri, "resources", "agents", "light", icon.file))
          .toString(),
        dark: webview
          .asWebviewUri(vscode.Uri.joinPath(extensionUri, "resources", "agents", "dark", icon.file))
          .toString()
      };
    } else {
      map[id] = webview
        .asWebviewUri(vscode.Uri.joinPath(extensionUri, "resources", "agents", icon.file))
        .toString();
    }
  }

  return map;
}

function iconDataUri(filePath: string): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const ext = path.extname(filePath).toLowerCase();
  const mime =
    ext === ".svg"
      ? "image/svg+xml"
      : ext === ".png"
        ? "image/png"
        : ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : "application/octet-stream";
  return `data:${mime};base64,${fs.readFileSync(filePath).toString("base64")}`;
}
