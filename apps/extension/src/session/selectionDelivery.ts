import * as path from "node:path";
import * as vscode from "vscode";
import { normalizeDirPath } from "../herdr/matcher";
import { t } from "../i18n";
import { deliverToSession } from "../notes/noteDelivery";
import type { SessionTarget } from "../notes/noteDelivery";
import { readTerminalText } from "../terminal/terminalInput";

function relativeReference(basePath: string | undefined, absolutePath: string): string {
  const base = normalizeDirPath(basePath);
  if (base) {
    const rel = path.relative(base, absolutePath);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel;
    }
  }
  return absolutePath;
}

export interface EditorSelectionParts {
  documentPath: string;
  range: string;
  selectedText: string;
}

export function editorSelectionParts(
  editor: vscode.TextEditor
): EditorSelectionParts | undefined {
  if (editor.selection.isEmpty) {
    return undefined;
  }
  const selectedText = editor.document.getText(editor.selection).trimEnd();
  if (!selectedText) {
    return undefined;
  }
  const startLine = editor.selection.start.line + 1;
  const endLine = editor.selection.end.line + 1;
  return {
    documentPath:
      editor.document.uri.scheme === "file"
        ? editor.document.uri.fsPath
        : editor.document.uri.toString(),
    range: startLine === endLine ? `L${startLine}` : `L${startLine}-${endLine}`,
    selectedText
  };
}

export function formatEditorSelection(
  parts: EditorSelectionParts,
  projectPath?: string
): string {
  return `@${relativeReference(projectPath, parts.documentPath)}#${parts.range}\n\`\`\`\n${parts.selectedText}\n\`\`\`\n`;
}

export function buildEditorSelectionText(
  editor: vscode.TextEditor,
  projectPath?: string
): string | undefined {
  const parts = editorSelectionParts(editor);
  return parts ? formatEditorSelection(parts, projectPath) : undefined;
}

export function buildTerminalSelectionText(terminalName: string, text: string): string {
  return `Selection from terminal "${terminalName}":\n\`\`\`\n${text.endsWith("\n") ? text : `${text}\n`}\`\`\`\n`;
}

export function resolveEditorFromArg(arg: unknown): vscode.TextEditor | undefined {
  if (arg && typeof arg === "object" && "document" in arg && "selection" in arg) {
    return arg as vscode.TextEditor;
  }
  const active = vscode.window.activeTextEditor;
  const uri = arg instanceof vscode.Uri ? arg : undefined;
  if (!uri) {
    return active;
  }
  if (active?.document.uri.toString() === uri.toString()) {
    return active;
  }
  return (
    vscode.window.visibleTextEditors.find(
      (editor) => editor.document.uri.toString() === uri.toString()
    ) ?? active
  );
}

export function terminalProjectPath(terminal: vscode.Terminal): string | undefined {
  const options = terminal.creationOptions;
  const cwd = "cwd" in options ? options.cwd : undefined;
  if (typeof cwd === "string") {
    return cwd;
  }
  return cwd?.fsPath;
}

export async function sendEditorSelectionToSession(
  context: vscode.ExtensionContext,
  arg?: unknown
): Promise<void> {
  const editor = resolveEditorFromArg(arg);
  if (!editor || editor.selection.isEmpty) {
    vscode.window.showInformationMessage(t("warning.noEditorSelection"));
    return;
  }

  const parts = editorSelectionParts(editor);
  if (!parts) {
    vscode.window.showInformationMessage(t("warning.noEditorSelection"));
    return;
  }

  const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
  await deliverToSession({
    context,
    projectPath: folder?.uri.fsPath,
    buildText: (target) => formatEditorSelection(parts, target.projectPath),
    success: (target) => {
      vscode.window.showInformationMessage(
        t("notification.selectionSentToTarget", target.label)
      );
    }
  });
}

export async function sendTerminalSelectionToSession(
  context: vscode.ExtensionContext,
  terminalArg?: vscode.Terminal
): Promise<void> {
  const terminal = terminalArg ?? vscode.window.activeTerminal;
  if (!terminal) {
    vscode.window.showInformationMessage(t("warning.noTerminalSelection"));
    return;
  }

  const selectedText = await readTerminalText(terminal);
  if (!selectedText?.trim()) {
    vscode.window.showInformationMessage(t("warning.noTerminalSelection"));
    return;
  }

  const projectPath =
    terminalProjectPath(terminal) ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;

  await deliverToSession({
    context,
    projectPath,
    excludeTerminal: terminal,
    buildText: () => buildTerminalSelectionText(terminal.name, selectedText),
    success: (target) => {
      vscode.window.showInformationMessage(
        t("notification.selectionSentToTarget", target.label)
      );
    }
  });
}
