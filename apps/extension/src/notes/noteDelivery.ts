import * as path from "node:path";
import * as vscode from "vscode";
import { listOpenAcpChatNoteTargets } from "../acp/acpChatManager";
import type { NoteRecord } from "../catalog/notes";
import { normalizeDirPath } from "../herdr/matcher";
import { t } from "../i18n";
import { listHerdrTerminalNoteTargets } from "../terminal/herdrTerminal";
import { listResumeTerminalNoteTargets } from "../terminal/resumeTerminal";

export type SessionTargetKind = "acp" | "terminal" | "herdr";

export interface SessionTarget {
  id: string;
  kind: SessionTargetKind;
  label: string;
  detail: string;
  projectPath?: string;
  terminal?: vscode.Terminal;
  prefill: boolean;
  insert(text: string): Promise<boolean>;
}

type SessionTargetItem = vscode.QuickPickItem & { target?: SessionTarget };

const LAST_TARGETS_KEY = "agentResume.noteDelivery.lastTargets";
const LAST_TARGETS_LIMIT = 64;

export function collectSessionTargets(): SessionTarget[] {
  const targets: SessionTarget[] = [];

  for (const chat of listOpenAcpChatNoteTargets()) {
    targets.push({
      id: chat.id,
      kind: "acp",
      label: chat.label,
      detail: `${chat.provider} · ACP`,
      projectPath: chat.projectPath,
      prefill: true,
      insert: async (text) => chat.insertText(text)
    });
  }

  for (const terminal of listResumeTerminalNoteTargets()) {
    targets.push({
      id: terminal.id,
      kind: "terminal",
      label: terminal.label,
      detail: `${terminal.provider} · VS Code`,
      projectPath: terminal.projectPath,
      terminal: terminal.terminal,
      prefill: true,
      insert: async (text) => terminal.insertText(text)
    });
  }

  for (const herdr of listHerdrTerminalNoteTargets()) {
    targets.push({
      id: herdr.id,
      kind: "herdr",
      label: herdr.label,
      detail: `${herdr.provider} · Herdr`,
      projectPath: herdr.projectPath,
      terminal: herdr.terminal,
      prefill: herdr.prefill,
      insert: (text) => herdr.insertText(text)
    });
  }

  return targets;
}

function covers(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function projectMatches(targetProject: string | undefined, noteProject: string): boolean {
  const target = normalizeDirPath(targetProject);
  const note = normalizeDirPath(noteProject);
  if (!target || !note) {
    return false;
  }
  return covers(target, note) || covers(note, target);
}

function loadLastTargets(context: vscode.ExtensionContext): Record<string, string> {
  const saved = context.globalState.get<Record<string, string>>(LAST_TARGETS_KEY, {});
  return saved && typeof saved === "object" ? saved : {};
}

async function rememberTarget(
  context: vscode.ExtensionContext,
  projectKey: string,
  targetId: string
): Promise<void> {
  const map = loadLastTargets(context);
  delete map[projectKey];
  map[projectKey] = targetId;
  const keys = Object.keys(map);
  for (const key of keys.slice(0, Math.max(0, keys.length - LAST_TARGETS_LIMIT))) {
    delete map[key];
  }
  await context.globalState.update(LAST_TARGETS_KEY, map);
}

function referencePath(target: SessionTarget, absolutePath: string): string {
  const base = normalizeDirPath(target.projectPath);
  if (base) {
    const rel = path.relative(base, absolutePath);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel;
    }
  }
  return absolutePath;
}

function buildNoteReference(target: SessionTarget, absolutePath: string): string {
  return `@${referencePath(target, absolutePath)} `;
}

function toItem(target: SessionTarget): SessionTargetItem {
  return {
    label: target.label,
    description: target.prefill
      ? target.detail
      : `${target.detail} · ${t("quickpick.sessionTargetSubmitOnly")}`,
    detail: target.projectPath,
    target
  };
}

function buildPickerItems(
  targets: SessionTarget[],
  scoped: SessionTarget[]
): SessionTargetItem[] {
  if (!scoped.length) {
    return targets.map(toItem);
  }
  const scopedIds = new Set(scoped.map((target) => target.id));
  const rest = targets.filter((target) => !scopedIds.has(target.id));
  const items = scoped.map(toItem);
  if (rest.length) {
    items.push({
      label: t("quickpick.sessionTargetsOther"),
      kind: vscode.QuickPickItemKind.Separator
    });
    items.push(...rest.map(toItem));
  }
  return items;
}

async function pickTarget(
  targets: SessionTarget[],
  scoped: SessionTarget[],
  lastId: string | undefined
): Promise<SessionTarget | undefined> {
  const ordered = [...targets].sort((a, b) => {
    if (a.id === lastId) {
      return -1;
    }
    if (b.id === lastId) {
      return 1;
    }
    return 0;
  });
  const scopedIds = new Set(scoped.map((target) => target.id));
  const orderedScoped = ordered.filter((target) => scopedIds.has(target.id));
  const picked = await vscode.window.showQuickPick(buildPickerItems(ordered, orderedScoped), {
    placeHolder: t("quickpick.selectSessionTarget"),
    matchOnDescription: true,
    matchOnDetail: true
  });
  return picked?.target;
}

export interface SessionDelivery {
  context: vscode.ExtensionContext;
  projectPath?: string;
  buildText(target: SessionTarget): string;
  excludeTerminal?: vscode.Terminal;
  success(target: SessionTarget): void;
}

/**
 * Inserts text into an open session's input without submitting it.
 *
 * ACP chat panels and VS Code terminals (including herdr terminals attached in this window) accept
 * text without Enter. A herdr terminal without a VS Code view can only receive a complete message
 * through `terminal.send`; that target is offered only after an explicit confirmation.
 */
export async function deliverToSession(delivery: SessionDelivery): Promise<boolean> {
  const allTargets = collectSessionTargets();
  const targets = delivery.excludeTerminal
    ? allTargets.filter((target) => target.terminal !== delivery.excludeTerminal)
    : allTargets;
  if (!targets.length) {
    vscode.window.showWarningMessage(t("warning.noSessionTargets"));
    return false;
  }

  const project = delivery.projectPath ?? "";
  const scoped = project
    ? targets.filter((target) => projectMatches(target.projectPath, project))
    : [];
  const lastTargets = loadLastTargets(delivery.context);
  const lastId = lastTargets[project] ?? lastTargets[""];

  let target: SessionTarget | undefined;
  if (scoped.length === 1) {
    target = scoped[0];
  } else if (!project && targets.length === 1) {
    target = targets[0];
  } else {
    target = await pickTarget(targets, scoped, lastId);
  }
  if (!target) {
    return false;
  }

  if (!target.prefill) {
    const confirmed = await vscode.window.showWarningMessage(
      t("warning.sessionSubmitRequired", target.label),
      { modal: true },
      t("action.send")
    );
    if (confirmed !== t("action.send")) {
      return false;
    }
  }

  const inserted = await target.insert(delivery.buildText(target));
  if (!inserted) {
    vscode.window.showWarningMessage(t("warning.sessionSendFailed", target.label));
    return false;
  }

  await rememberTarget(delivery.context, project, target.id);
  delivery.success(target);
  return true;
}

/**
 * Inserts a note's `@path` reference into an open session's input without submitting it.
 */
export async function deliverNoteToSession(
  record: NoteRecord,
  absolutePath: string,
  context: vscode.ExtensionContext
): Promise<void> {
  await deliverToSession({
    context,
    projectPath: record.projectPath ?? "",
    buildText: (target) => buildNoteReference(target, absolutePath),
    success: (target) => {
      vscode.window.showInformationMessage(
        t("notification.noteSentToTarget", record.filename, target.label)
      );
    }
  });
}
