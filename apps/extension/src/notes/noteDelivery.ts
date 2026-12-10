import * as path from "node:path";
import * as vscode from "vscode";
import { listOpenAcpChatNoteTargets } from "../acp/acpChatManager";
import type { NoteRecord } from "../catalog/notes";
import { normalizeDirPath } from "../herdr/matcher";
import { t } from "../i18n";
import { listHerdrTerminalNoteTargets } from "../terminal/herdrTerminal";
import { listResumeTerminalNoteTargets } from "../terminal/resumeTerminal";

export type NoteTargetKind = "acp" | "terminal" | "herdr";

export interface NoteTarget {
  id: string;
  kind: NoteTargetKind;
  label: string;
  detail: string;
  projectPath?: string;
  prefill: boolean;
  insert(text: string): Promise<boolean>;
}

type NoteTargetItem = vscode.QuickPickItem & { target?: NoteTarget };

const LAST_TARGETS_KEY = "agentResume.noteDelivery.lastTargets";
const LAST_TARGETS_LIMIT = 64;

function collectNoteTargets(): NoteTarget[] {
  const targets: NoteTarget[] = [];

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

function buildReference(target: NoteTarget, absolutePath: string): string {
  const base = normalizeDirPath(target.projectPath);
  if (base) {
    const rel = path.relative(base, absolutePath);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return `@${rel} `;
    }
  }
  return `@${absolutePath} `;
}

function toItem(target: NoteTarget): NoteTargetItem {
  return {
    label: target.label,
    description: target.prefill
      ? target.detail
      : `${target.detail} · ${t("quickpick.noteTargetSubmitOnly")}`,
    detail: target.projectPath,
    target
  };
}

function buildPickerItems(targets: NoteTarget[], scoped: NoteTarget[]): NoteTargetItem[] {
  if (!scoped.length) {
    return targets.map(toItem);
  }
  const scopedIds = new Set(scoped.map((target) => target.id));
  const rest = targets.filter((target) => !scopedIds.has(target.id));
  const items = scoped.map(toItem);
  if (rest.length) {
    items.push({
      label: t("quickpick.noteTargetsOther"),
      kind: vscode.QuickPickItemKind.Separator
    });
    items.push(...rest.map(toItem));
  }
  return items;
}

async function pickTarget(
  targets: NoteTarget[],
  scoped: NoteTarget[],
  lastId: string | undefined
): Promise<NoteTarget | undefined> {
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
    placeHolder: t("quickpick.selectNoteTarget"),
    matchOnDescription: true,
    matchOnDetail: true
  });
  return picked?.target;
}

/**
 * Inserts a note's `@path` reference into an open session's input without submitting it.
 *
 * ACP chat panels and VS Code terminals (including herdr terminals attached in this window) accept
 * text without Enter. A herdr terminal without a VS Code view can only receive a complete message
 * through `terminal.send`; that target is offered only after an explicit confirmation.
 */
export async function deliverNoteToSession(
  record: NoteRecord,
  absolutePath: string,
  context: vscode.ExtensionContext
): Promise<void> {
  const targets = collectNoteTargets();
  if (!targets.length) {
    vscode.window.showWarningMessage(t("warning.noNoteTargets"));
    return;
  }

  const noteProject = record.projectPath ?? "";
  const scoped = noteProject
    ? targets.filter((target) => projectMatches(target.projectPath, noteProject))
    : [];
  const lastTargets = loadLastTargets(context);
  const lastId = lastTargets[noteProject] ?? lastTargets[""];

  let target: NoteTarget | undefined;
  if (scoped.length === 1) {
    target = scoped[0];
  } else if (!noteProject && targets.length === 1) {
    target = targets[0];
  } else {
    target = await pickTarget(targets, scoped, lastId);
  }
  if (!target) {
    return;
  }

  if (!target.prefill) {
    const confirmed = await vscode.window.showWarningMessage(
      t("warning.noteSubmitRequired", target.label),
      { modal: true },
      t("action.send")
    );
    if (confirmed !== t("action.send")) {
      return;
    }
  }

  const inserted = await target.insert(buildReference(target, absolutePath));
  if (!inserted) {
    vscode.window.showWarningMessage(t("warning.noteSendFailed", target.label));
    return;
  }

  await rememberTarget(context, noteProject, target.id);
  vscode.window.showInformationMessage(
    t("notification.noteSentToTarget", record.filename, target.label)
  );
}
