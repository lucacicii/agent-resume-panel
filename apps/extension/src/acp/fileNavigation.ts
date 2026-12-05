import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AcpToolCallLocation } from "./types";

export interface ParsedFileReference {
  rawPath: string;
  line?: number;
  endLine?: number;
  column?: number;
}

export interface ResolveTargetFileOptions {
  sessionCwd: string;
  workspaceRoots: string[];
  existsSync?: (target: string) => boolean;
  statSync?: (target: string) => { isDirectory(): boolean };
}

export interface ResolvedTargetFile {
  resolvedPath: string;
  isDirectory: boolean;
}

export interface WorkspaceCheckOptions {
  realpathSync?: (target: string) => string;
  caseInsensitive?: boolean;
}

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const URI_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

function parsePositiveInt(value: string | undefined): number | undefined {
  if (!value) {
    return undefined;
  }
  const num = Number.parseInt(value, 10);
  return Number.isFinite(num) && num >= 1 ? num : undefined;
}

function parseLineFragment(fragment: string): { line?: number; endLine?: number; column?: number } {
  const cleaned = fragment.replace(/^#/, "").trim();
  if (!cleaned) {
    return {};
  }

  // Matches: L10, L10-L20, L10C5, L10C5-L20C10, L10-20, 10, 10-20, 10:5
  const hashLineMatch = cleaned.match(
    /^L?(\d+)(?:(?:C|:)(\d+))?(?:-L?(\d+)(?:(?:C|:)\d+)?)?$/i
  );
  if (!hashLineMatch) {
    return {};
  }

  const line = parsePositiveInt(hashLineMatch[1]);
  const column = parsePositiveInt(hashLineMatch[2]);
  const endLine = parsePositiveInt(hashLineMatch[3]);
  return {
    line,
    column,
    endLine: endLine && line && endLine >= line ? endLine : undefined
  };
}

function stripTrailingPosition(raw: string): ParsedFileReference {
  // 1. Check trailing hash fragment like file.ts#L10-L20 or file.ts#L10C5
  const hashIndex = raw.indexOf("#");
  if (hashIndex > 0) {
    const base = raw.slice(0, hashIndex);
    const frag = raw.slice(hashIndex + 1);
    const parsedFrag = parseLineFragment(frag);
    if (parsedFrag.line !== undefined) {
      return { rawPath: base, ...parsedFrag };
    }
  }

  // 2. Check TypeScript / MSBuild style: file.ts(42,10) or file.ts(42)
  const parenMatch = raw.match(/^(.*)\((\d+)(?:,(\d+))?\)$/);
  if (parenMatch && parenMatch[1]) {
    const line = parsePositiveInt(parenMatch[2]);
    const column = parsePositiveInt(parenMatch[3]);
    if (line !== undefined) {
      return { rawPath: parenMatch[1], line, column };
    }
  }

  // 3. Check colon-delimited suffixes:
  //    file.ts:42:10, file.ts:42-55, file.ts:42
  const colonRangeMatch = raw.match(/^(.*):(\d+)-(\d+)$/);
  if (colonRangeMatch && colonRangeMatch[1]) {
    const line = parsePositiveInt(colonRangeMatch[2]);
    const endLine = parsePositiveInt(colonRangeMatch[3]);
    if (line !== undefined) {
      return {
        rawPath: colonRangeMatch[1],
        line,
        endLine: endLine && endLine >= line ? endLine : undefined
      };
    }
  }

  const colonLineColMatch = raw.match(/^(.*):(\d+):(\d+)$/);
  if (colonLineColMatch && colonLineColMatch[1]) {
    const line = parsePositiveInt(colonLineColMatch[2]);
    const column = parsePositiveInt(colonLineColMatch[3]);
    if (line !== undefined) {
      return { rawPath: colonLineColMatch[1], line, column };
    }
  }

  const colonLineMatch = raw.match(/^(.*):(\d+)$/);
  if (colonLineMatch && colonLineMatch[1]) {
    const line = parsePositiveInt(colonLineMatch[2]);
    if (line !== undefined) {
      return { rawPath: colonLineMatch[1], line };
    }
  }

  return { rawPath: raw };
}

function expandUserHome(input: string): string {
  if (input === "~") {
    return os.homedir();
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  if (input.startsWith("$HOME/")) {
    return path.join(os.homedir(), input.slice("$HOME/".length));
  }
  return input;
}

function decodeUriPath(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

export function parseFileReference(input: string): ParsedFileReference | null {
  if (typeof input !== "string") {
    return null;
  }

  const trimmed = input.trim().replace(/^<(.+)>$/, "$1");
  if (!trimmed || trimmed.startsWith("#")) {
    return null;
  }

  // Handle file:// URI
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      let filePath = decodeUriPath(url.pathname);
      // On Windows, file:///C:/foo -> /C:/foo -> C:/foo
      if (/^\/[a-zA-Z]:[\\/]/.test(filePath)) {
        filePath = filePath.slice(1);
      }
      if (url.hostname && url.hostname.toLowerCase() !== "localhost") {
        filePath = `//${url.hostname}${filePath}`;
      }
      const fromHash = parseLineFragment(url.hash);
      const fromSuffix = stripTrailingPosition(filePath);
      const rawPath = fromSuffix.rawPath;
      if (!rawPath) {
        return null;
      }
      return {
        rawPath,
        line: fromHash.line ?? fromSuffix.line,
        endLine: fromHash.endLine ?? fromSuffix.endLine,
        column: fromHash.column ?? fromSuffix.column
      };
    } catch {
      return null;
    }
  }

  // Reject non-file URI schemes (http:, https:, mailto:, vscode:, etc.), but allow Windows drive paths (C:\...)
  if (!WINDOWS_DRIVE_RE.test(trimmed)) {
    const schemeMatch = trimmed.match(URI_SCHEME_RE);
    if (schemeMatch) {
      return null;
    }
  }

  const parsed = stripTrailingPosition(trimmed);
  const expanded = expandUserHome(parsed.rawPath.trim());
  if (!expanded) {
    return null;
  }

  return {
    rawPath: expanded,
    line: parsed.line,
    endLine: parsed.endLine,
    column: parsed.column
  };
}

export function resolveTargetFilePath(
  rawPath: string,
  options: ResolveTargetFileOptions
): ResolvedTargetFile | null {
  const exists = options.existsSync ?? fs.existsSync;
  const stat = options.statSync ?? fs.statSync;

  const trimmed = rawPath.trim();
  if (!trimmed) {
    return null;
  }

  const expanded = expandUserHome(trimmed);
  const candidates: string[] = [];
  const pushUnique = (candidate: string) => {
    const resolved = path.resolve(candidate);
    if (!candidates.includes(resolved)) {
      candidates.push(resolved);
    }
  };

  if (path.isAbsolute(expanded) || WINDOWS_DRIVE_RE.test(expanded)) {
    pushUnique(expanded);
  } else {
    if (options.sessionCwd) {
      pushUnique(path.resolve(options.sessionCwd, expanded));
    }
    for (const root of options.workspaceRoots) {
      if (root) {
        pushUnique(path.resolve(root, expanded));
      }
    }
  }

  for (const candidate of candidates) {
    try {
      if (!exists(candidate)) {
        continue;
      }
      const info = stat(candidate);
      return {
        resolvedPath: candidate,
        isDirectory: info.isDirectory()
      };
    } catch {
      // Ignore permission/stat errors and try next candidate.
    }
  }

  return null;
}

function normalizeForComparison(
  target: string,
  realpathSync: (p: string) => string,
  caseInsensitive: boolean
): string {
  let resolved: string;
  try {
    resolved = realpathSync(target);
  } catch {
    resolved = path.resolve(target);
  }
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}

export function isPathInWorkspace(
  targetPath: string,
  workspaceRoots: string[],
  options?: WorkspaceCheckOptions
): boolean {
  if (!targetPath || !workspaceRoots.length) {
    return false;
  }

  const realpathSync = options?.realpathSync ?? fs.realpathSync;
  const caseInsensitive =
    options?.caseInsensitive ?? (process.platform === "darwin" || process.platform === "win32");

  const normalizedTarget = normalizeForComparison(targetPath, realpathSync, caseInsensitive);

  for (const root of workspaceRoots) {
    if (!root) {
      continue;
    }
    const normalizedRoot = normalizeForComparison(root, realpathSync, caseInsensitive);
    const relative = path.relative(normalizedRoot, normalizedTarget);
    if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
      return true;
    }
  }

  return false;
}

const INPUT_PATH_KEYS = [
  "path",
  "file_path",
  "filePath",
  "Path",
  "TargetFile",
  "AbsolutePath",
  "target_file",
  "filename",
  "file"
];

const INPUT_LINE_KEYS = ["line", "startLine", "StartLine", "line_number", "lineNumber"];

export function extractToolCallLocationsFromInput(
  rawInput: unknown
): AcpToolCallLocation[] | undefined {
  let obj: Record<string, unknown> | null = null;
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    obj = rawInput as Record<string, unknown>;
  } else if (typeof rawInput === "string" && rawInput.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawInput);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }

  if (!obj) {
    return undefined;
  }

  let foundPath: string | undefined;
  for (const key of INPUT_PATH_KEYS) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) {
      foundPath = value.trim();
      break;
    }
  }

  if (!foundPath) {
    return undefined;
  }

  let foundLine: number | undefined;
  for (const key of INPUT_LINE_KEYS) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
      foundLine = Math.floor(value);
      break;
    }
  }

  const location: AcpToolCallLocation = { path: foundPath };
  if (foundLine !== undefined) {
    location.line = foundLine;
  }
  return [location];
}
