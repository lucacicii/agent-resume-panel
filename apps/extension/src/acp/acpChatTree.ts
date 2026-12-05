import * as path from "node:path";
import * as vscode from "vscode";
import { basenameOrPath } from "../history/pathUtils";
import { t } from "../i18n";
import { formatProjectLabel } from "../projects/projectAliases";
import { acpRelativeTime } from "../util/relativeTime";
import { agentIconPath } from "../icons/agentIcons";
import { matchesProjectScope, ProjectFilterScope } from "../filter/projectFilter";
import { formatRuntimeStatusBadge, formatRuntimeStatusTooltip } from "../status/format";
import type { SessionRuntimeStatus } from "../status/types";
import { AcpSessionRecord } from "./types";

export type AcpChatTreeNode =
  | { kind: "recentRoot" }
  | { kind: "projectsRoot" }
  | { kind: "warning"; message: string }
  | { kind: "empty" }
  | { kind: "filterEmpty" }
  | { kind: "project"; projectPath: string; records: AcpSessionRecord[] }
  | { kind: "chat"; record: AcpSessionRecord; showProjectName?: boolean };

const recentInitialLimit = 15;

export class AcpChatTreeProvider implements vscode.TreeDataProvider<AcpChatTreeNode> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<AcpChatTreeNode | undefined | null | void>();
  readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private records: AcpSessionRecord[] = [];
  private warnings: string[] = [];
  private recentVisibleCount = recentInitialLimit;
  private projectAliasResolver: (projectPath: string) => string | undefined = () => undefined;
  private runtimeStatusResolver: (chatId: string) => SessionRuntimeStatus | undefined = () => undefined;
  private projectFilter?: ProjectFilterScope;

  constructor(private readonly extensionUri?: vscode.Uri) {}

  setRuntimeStatusResolver(resolver: (chatId: string) => SessionRuntimeStatus | undefined): void {
    this.runtimeStatusResolver = resolver;
  }

  setProjectAliasResolver(resolver: (projectPath: string) => string | undefined): void {
    this.projectAliasResolver = resolver;
    this.onDidChangeTreeDataEmitter.fire();
  }

  setProjectFilter(filter?: ProjectFilterScope): void {
    this.projectFilter = filter;
    this.recentVisibleCount = recentInitialLimit;
    this.onDidChangeTreeDataEmitter.fire();
  }

  private filteredRecords(): AcpSessionRecord[] {
    if (!this.projectFilter) {
      return this.records;
    }
    const filter = this.projectFilter;
    return this.records.filter((record) => matchesProjectScope(record.projectPath, filter));
  }

  getProjectDisplayName(projectPath: string): string {
    return formatProjectLabel(projectPath, this.projectAliasResolver(projectPath));
  }

  setData(records: AcpSessionRecord[], warnings: string[] = []): void {
    this.records = records;
    this.warnings = warnings;
    this.recentVisibleCount = recentInitialLimit;
    this.onDidChangeTreeDataEmitter.fire();
  }

  refresh(): void {
    this.onDidChangeTreeDataEmitter.fire();
  }

  getRecords(): AcpSessionRecord[] {
    return this.records;
  }

  getRecordFromNode(node: unknown): AcpSessionRecord | undefined {
    if (isAcpChatNode(node)) {
      return node.record;
    }
    if (isAcpChatRecord(node)) {
      return node;
    }
    return undefined;
  }

  getProjectFromNode(node: unknown): string | undefined {
    if (isAcpProjectNode(node)) {
      return node.projectPath;
    }
    if (isAcpChatNode(node)) {
      return node.record.projectPath;
    }
    return undefined;
  }

  getChatTooltipText(record: AcpSessionRecord): string {
    const title = record.title || t("tree.acp.defaultTitle");
    const runtimeStatus = this.runtimeStatusResolver(record.id);
    return [
      title,
      t("tree.acp.tooltipAcpAgent", record.provider),
      runtimeStatus ? formatRuntimeStatusTooltip(runtimeStatus) : undefined,
      t("tree.acp.tooltipProject", record.projectPath),
      t("tree.acp.tooltipMessages", record.messageCount),
      record.acpSessionId ? t("tree.acp.tooltipAcpSession", record.acpSessionId) : undefined,
      t("tree.acp.tooltipChatId", record.id)
    ]
      .filter(Boolean)
      .join("\n");
  }

  getProjectTooltipText(projectPath: string): string {
    return buildAcpProjectTooltip(projectPath, this.projectAliasResolver(projectPath));
  }

  getTreeItem(element: AcpChatTreeNode): vscode.TreeItem {
    switch (element.kind) {
      case "recentRoot":
        return rootItem(t("tree.acp.recentChats"), "clock", "acp.recentRoot");
      case "projectsRoot":
        return rootItem(t("tree.acp.byProject"), "folder-library", "acp.projectsRoot");
      case "warning": {
        const item = new vscode.TreeItem(element.message, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon("warning");
        return item;
      }
      case "empty": {
        const item = new vscode.TreeItem(t("tree.acp.noChatsYet"), vscode.TreeItemCollapsibleState.None);
        item.description = t("tree.acp.noChatsYetDescription");
        item.iconPath = new vscode.ThemeIcon("info");
        return item;
      }
      case "filterEmpty": {
        const item = new vscode.TreeItem(t("tree.currentProjectFilter.emptyAcp"), vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon("filter");
        return item;
      }
      case "project": {
        const alias = this.projectAliasResolver(element.projectPath);
        const item = new vscode.TreeItem(
          this.getProjectDisplayName(element.projectPath),
          vscode.TreeItemCollapsibleState.Collapsed
        );
        item.description = `${element.records.length}`;
        item.tooltip = buildAcpProjectTooltip(element.projectPath, alias);
        item.iconPath = new vscode.ThemeIcon("folder");
        item.contextValue = "agentResume.acpProject";
        return item;
      }
      case "chat":
        return chatItem(
          element.record,
          element.showProjectName,
          (path) => this.getProjectDisplayName(path),
          this.extensionUri,
          this.runtimeStatusResolver(element.record.id)
        );
    }
  }

  getChildren(element?: AcpChatTreeNode): AcpChatTreeNode[] {
    const records = this.filteredRecords();

    if (!element) {
      const roots: AcpChatTreeNode[] = [];
      if (this.warnings.length) {
        roots.push(...this.warnings.map((message) => ({ kind: "warning" as const, message })));
      }
      if (!records.length && !this.warnings.length) {
        roots.push(this.projectFilter ? { kind: "filterEmpty" } : { kind: "empty" });
      }
      roots.push({ kind: "recentRoot" }, { kind: "projectsRoot" });
      return roots;
    }

    if (element.kind === "recentRoot") {
      return records
        .slice(0, this.recentVisibleCount)
        .map((record) => ({ kind: "chat" as const, record, showProjectName: true }));
    }

    if (element.kind === "projectsRoot") {
      return groupByProject(records);
    }

    if (element.kind === "project") {
      return element.records.map((record) => ({ kind: "chat" as const, record }));
    }

    return [];
  }
}

function rootItem(label: string, icon: string, id: string): vscode.TreeItem {
  const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Expanded);
  item.id = id;
  item.iconPath = new vscode.ThemeIcon(icon);
  return item;
}

function buildAcpProjectTooltip(projectPath: string, alias?: string): string {
  const trimmed = alias?.trim();
  if (!trimmed) {
    return projectPath;
  }

  return `${t("tree.tooltipProjectAlias", trimmed)}\n${projectPath}`;
}

function chatItem(
  record: AcpSessionRecord,
  showProjectName = false,
  projectDisplayName: (projectPath: string) => string = basenameOrPath,
  extensionUri?: vscode.Uri,
  runtimeStatus?: SessionRuntimeStatus
): vscode.TreeItem {
  const title = record.title || t("tree.acp.defaultTitle");
  const label = showProjectName ? `${projectDisplayName(record.projectPath)} · ${title}` : title;
  const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  const baseDesc = t("tree.acp.description", record.provider, acpRelativeTime(record.updatedAt));
  item.description = runtimeStatus ? `${formatRuntimeStatusBadge(runtimeStatus)} · ${baseDesc}` : baseDesc;
  item.tooltip = [
    title,
    t("tree.acp.tooltipAcpAgent", record.provider),
    runtimeStatus ? formatRuntimeStatusTooltip(runtimeStatus) : undefined,
    t("tree.acp.tooltipProject", record.projectPath),
    t("tree.acp.tooltipMessages", record.messageCount),
    record.acpSessionId ? t("tree.acp.tooltipAcpSession", record.acpSessionId) : undefined,
    t("tree.acp.tooltipChatId", record.id)
  ]
    .filter(Boolean)
    .join("\n");
  item.iconPath = agentIconPath(extensionUri, record.provider);
  item.contextValue = `agentResume.acpChat.${record.provider}`;
  item.command = {
    command: "agentResume.openAcpChat",
    title: t("tree.acp.commandOpen"),
    arguments: [{ kind: "chat", record } satisfies AcpChatTreeNode & { kind: "chat" }]
  };
  return item;
}

function groupByProject(records: AcpSessionRecord[]): AcpChatTreeNode[] {
  const byPath = new Map<string, AcpSessionRecord[]>();
  for (const record of records) {
    const projectPath = path.resolve(record.projectPath || process.env.HOME || "");
    const bucket = byPath.get(projectPath) ?? [];
    bucket.push(record);
    byPath.set(projectPath, bucket);
  }

  return [...byPath.entries()]
    .map(([projectPath, projectRecords]) => ({
      kind: "project" as const,
      projectPath,
      records: projectRecords.sort((a, b) => b.updatedAt - a.updatedAt)
    }))
    .sort((a, b) => (b.records[0]?.updatedAt ?? 0) - (a.records[0]?.updatedAt ?? 0) || a.projectPath.localeCompare(b.projectPath));
}

function isAcpChatNode(value: unknown): value is { kind: "chat"; record: AcpSessionRecord } {
  return Boolean(value && typeof value === "object" && (value as { kind?: string }).kind === "chat" && (value as { record?: unknown }).record);
}

function isAcpProjectNode(value: unknown): value is { kind: "project"; projectPath: string } {
  return Boolean(
    value &&
      typeof value === "object" &&
      (value as { kind?: string }).kind === "project" &&
      typeof (value as { projectPath?: unknown }).projectPath === "string"
  );
}

function isAcpChatRecord(value: unknown): value is AcpSessionRecord {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as { id?: unknown }).id === "string" &&
      typeof (value as { projectPath?: unknown }).projectPath === "string" &&
      typeof (value as { provider?: unknown }).provider === "string"
  );
}
