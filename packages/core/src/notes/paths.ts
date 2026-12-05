import { createHash } from "node:crypto";
import * as path from "node:path";
import type { AgentProvider } from "../catalog/types";
import { basenameOrPath, expandHome, normalizeProjectPath } from "../pathUtils";
import { noteAssetsDirName } from "./naming";

export const NOTES_ROOT_SEGMENT = "notes";

export type NoteScope = "library" | "session" | "project";

export interface LibraryNoteOwner {
  scope: "library";
}

export interface ProjectNoteOwner {
  scope: "project";
  projectPath: string;
}

export interface SessionNoteOwner {
  scope: "session";
  provider: AgentProvider;
  sessionId: string;
  projectPath?: string;
}

export type NoteOwner = LibraryNoteOwner | ProjectNoteOwner | SessionNoteOwner;

export const LIBRARY_REL_DIR = "library";

export interface NoteOwnerJson {
  scope: NoteScope;
  projectPath?: string;
  provider?: string;
  sessionId?: string;
}

export function notesRoot(panelHome: string): string {
  return path.join(expandHome(panelHome), NOTES_ROOT_SEGMENT);
}

export function sessionDirKey(sessionId: string): string {
  return Buffer.from(sessionId, "utf8").toString("base64url");
}

export function projectDirKey(projectPath: string): string {
  const normalized = normalizeProjectPath(projectPath);
  const base =
    basenameOrPath(normalized)
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || "project";
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
  return `${base}__${hash}`;
}

export function sessionNoteRelDir(provider: string, sessionId: string): string {
  return path.posix.join("sessions", provider, sessionDirKey(sessionId));
}

export function sessionNoteAbsDir(panelHome: string, provider: string, sessionId: string): string {
  return path.join(notesRoot(panelHome), ...sessionNoteRelDir(provider, sessionId).split("/"));
}

export function sessionTodolistRelMdPath(provider: string, sessionId: string): string {
  return path.join(NOTES_ROOT_SEGMENT, ...sessionNoteRelDir(provider, sessionId).split("/"), "todolist.md");
}

export function sessionTodolistAbsPath(panelHome: string, provider: string, sessionId: string): string {
  return path.join(sessionNoteAbsDir(panelHome, provider, sessionId), "todolist.md");
}

export function ownerRelDir(owner: NoteOwner): string {
  if (owner.scope === "library") {
    return LIBRARY_REL_DIR;
  }
  if (owner.scope === "project") {
    return path.posix.join("projects", projectDirKey(owner.projectPath));
  }
  return sessionNoteRelDir(owner.provider, owner.sessionId);
}

/** Validate a single subdirectory name segment (non-empty, no separators, dot-prefix, or `.assets`). */
export function validateNoteDirName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") {
    throw new Error("Invalid folder name.");
  }
  if (trimmed.startsWith(".")) {
    throw new Error("Folder name cannot start with '.'.");
  }
  if (trimmed.toLowerCase().endsWith(".assets")) {
    throw new Error("Folder name cannot end with '.assets'.");
  }
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(trimmed)) {
    throw new Error("Folder name contains invalid characters.");
  }
  return trimmed;
}

/** Normalize a POSIX-style relative path inside an owner directory, or throw if invalid. */
export function normalizeSubPath(subPath?: string): string | undefined {
  if (!subPath || !subPath.trim()) {
    return undefined;
  }
  const segments = subPath
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) {
    return undefined;
  }
  return segments.map((seg) => validateNoteDirName(seg)).join("/");
}

/** Normalize a `notes/`-relative directory path to POSIX `/` form and reject unsafe segments. */
export function normalizeRelDir(relDir: string): string {
  const segments = relDir
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) {
    throw new Error("Invalid note directory path.");
  }
  for (const seg of segments) {
    if (seg === "." || seg === ".." || seg.toLowerCase().endsWith(".assets")) {
      throw new Error(`Invalid note directory segment: ${seg}`);
    }
  }
  return segments.join("/");
}

export function ownerRelDirWithSubPath(owner: NoteOwner, subPath?: string): string {
  const base = normalizeRelDir(ownerRelDir(owner));
  const cleanSub = normalizeSubPath(subPath);
  return cleanSub ? `${base}/${cleanSub}` : base;
}

export function absDirFromRelDir(panelHome: string, relDir: string): string {
  const clean = normalizeRelDir(relDir);
  return path.join(notesRoot(panelHome), ...clean.split("/"));
}

export function noteRelMdPathInDir(relDir: string, filename: string): string {
  const clean = normalizeRelDir(relDir);
  return path.join(NOTES_ROOT_SEGMENT, ...clean.split("/"), filename);
}

export function noteAbsMdPathInDir(panelHome: string, relDir: string, filename: string): string {
  return path.join(absDirFromRelDir(panelHome, relDir), filename);
}

/** Return the canonical owner root relDir (`library`, `projects/<key>`, `sessions/<provider>/<key>`). */
export function ownerRelDirFromRelDir(relDir: string): string | undefined {
  const clean = normalizeRelDir(relDir);
  const parts = clean.split("/");
  if (parts[0] === LIBRARY_REL_DIR) {
    return LIBRARY_REL_DIR;
  }
  if (parts[0] === "projects" && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  if (parts[0] === "sessions" && parts.length >= 3) {
    return `${parts[0]}/${parts[1]}/${parts[2]}`;
  }
  return undefined;
}

/** Return the parent directory within the owner tree, or `undefined` at an owner root. */
export function parentRelDir(relDir: string): string | undefined {
  const clean = normalizeRelDir(relDir);
  const ownerRoot = ownerRelDirFromRelDir(clean);
  if (!ownerRoot || clean === ownerRoot) {
    return undefined;
  }
  const idx = clean.lastIndexOf("/");
  return idx > 0 ? clean.slice(0, idx) : undefined;
}

export function isOwnerRootRelDir(relDir: string): boolean {
  const clean = normalizeRelDir(relDir);
  return ownerRelDirFromRelDir(clean) === clean;
}

/**
 * Only project/session owner directories and custom subdirectories can be archived.
 * The `library` root itself (and container segments `projects`, `sessions`, `sessions/<p>`) cannot.
 */
export function isArchivableRelDir(relDir: string): boolean {
  const clean = normalizeRelDir(relDir);
  const ownerRoot = ownerRelDirFromRelDir(clean);
  if (!ownerRoot) {
    return false;
  }
  return clean !== LIBRARY_REL_DIR;
}

/**
 * Return `[relDir, parent, ...]` for every archivable ancestor directory up to the owner boundary.
 */
export function ancestorArchivableRelDirs(relDir: string): string[] {
  const out: string[] = [];
  let cur: string | undefined = normalizeRelDir(relDir);
  while (cur) {
    if (isArchivableRelDir(cur)) {
      out.push(cur);
    }
    cur = parentRelDir(cur);
  }
  return out;
}

export function ownerAbsDir(panelHome: string, owner: NoteOwner): string {
  return path.join(notesRoot(panelHome), ownerRelDir(owner));
}

export function noteRelMdPath(owner: NoteOwner, filename: string): string {
  return path.join(NOTES_ROOT_SEGMENT, ownerRelDir(owner), filename);
}

export function noteAbsMdPath(panelHome: string, owner: NoteOwner, filename: string): string {
  return path.join(ownerAbsDir(panelHome, owner), filename);
}

export function noteAbsAssetsDir(panelHome: string, owner: NoteOwner, filename: string): string {
  return path.join(ownerAbsDir(panelHome, owner), noteAssetsDirName(filename));
}

export function absFromRelMdPath(panelHome: string, relMdPath: string): string {
  return path.join(expandHome(panelHome), relMdPath);
}

export function relMdPathFromAbs(panelHome: string, absPath: string): string | undefined {
  const root = expandHome(panelHome);
  const normalizedAbs = path.resolve(absPath);
  const normalizedRoot = path.resolve(root);
  if (normalizedAbs === normalizedRoot || !normalizedAbs.startsWith(normalizedRoot + path.sep)) {
    return undefined;
  }
  return path.relative(normalizedRoot, normalizedAbs);
}

export function isNotesMarkdownPath(panelHome: string, absPath: string): boolean {
  const rel = relMdPathFromAbs(panelHome, absPath);
  if (!rel || !rel.startsWith(`${NOTES_ROOT_SEGMENT}${path.sep}`) || !rel.endsWith(".md")) {
    return false;
  }
  if (rel.includes(`${path.sep}.assets${path.sep}`) || rel.includes(".assets" + path.sep)) {
    return false;
  }
  const parts = rel.split(path.sep);
  return !parts.some((p) => p.endsWith(".assets"));
}

export function ownerJsonPath(ownerDir: string): string {
  return path.join(ownerDir, ".owner.json");
}

export function serializeOwner(owner: NoteOwner): NoteOwnerJson {
  if (owner.scope === "library") {
    return { scope: "library" };
  }
  if (owner.scope === "project") {
    return { scope: "project", projectPath: normalizeProjectPath(owner.projectPath) };
  }
  return {
    scope: "session",
    provider: owner.provider,
    sessionId: owner.sessionId,
    projectPath: owner.projectPath ? normalizeProjectPath(owner.projectPath) : undefined
  };
}

export function parseOwnerJson(raw: unknown): NoteOwner | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const obj = raw as NoteOwnerJson;
  if (obj.scope === "library") {
    return { scope: "library" };
  }
  if (obj.scope === "project" && typeof obj.projectPath === "string" && obj.projectPath.trim()) {
    return { scope: "project", projectPath: normalizeProjectPath(obj.projectPath) };
  }
  if (
    obj.scope === "session" &&
    typeof obj.provider === "string" &&
    typeof obj.sessionId === "string" &&
    obj.sessionId.trim()
  ) {
    return {
      scope: "session",
      provider: obj.provider as AgentProvider,
      sessionId: obj.sessionId,
      projectPath: obj.projectPath ? normalizeProjectPath(obj.projectPath) : undefined
    };
  }
  return undefined;
}