import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  acpSessionsPath as coreAcpSessionsPath,
  acpThreadPath as coreAcpThreadPath,
  appendAcpThreadMessage,
  catalogDbPath,
  deleteAcpSessionFromCatalog,
  deleteAcpSessionRecord,
  deleteAcpThreadMessage,
  ensureAcpStoreDirs,
  ensureExtensionCatalogSchema,
  getAcpSessionRecord,
  insertAcpSessionRecord,
  loadAcpSessionRecords,
  loadAcpThreadMessages,
  reconcileProjectsFromSessions,
  unarchiveProjectForPathIfArchived,
  updateAcpSessionRecord,
  upsertAcpSessionInCatalog
} from "@agent-resume/core";
import type {
  AcpAgentProvider,
  AcpChatMessage,
  AcpImageAttachment,
  AcpSessionRecord,
  IncomingAcpImage
} from "./types.js";

export const ACP_MAX_IMAGES_PER_MESSAGE = 4;
export const ACP_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const ACP_ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif"
]);

export function defaultPanelHome(): string {
  const fromEnv = process.env.AGENT_RESUME_PANEL_HOME?.trim();
  if (fromEnv) {
    return expandHomePath(fromEnv);
  }
  return path.join(os.homedir(), ".agent-resume-panel");
}

export function expandHomePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function acpRunDir(panelHome: string): string {
  return path.join(panelHome, "acp", "run");
}

export function acpHostSocketPath(panelHome: string, chatId: string): string {
  const safeId = chatId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(acpRunDir(panelHome), `${safeId}.sock`);
}

export function acpSessionsPath(panelHome: string): string {
  return coreAcpSessionsPath(panelHome);
}

export function acpThreadPath(panelHome: string, sessionId: string): string {
  return coreAcpThreadPath(panelHome, sessionId);
}

export async function ensureAcpDirs(panelHome: string): Promise<void> {
  await ensureAcpStoreDirs(panelHome);
}

export async function loadAcpRecords(panelHome: string): Promise<AcpSessionRecord[]> {
  return loadAcpSessionRecords<AcpSessionRecord>(panelHome);
}

export async function getAcpRecord(panelHome: string, id: string): Promise<AcpSessionRecord | undefined> {
  return getAcpSessionRecord<AcpSessionRecord>(panelHome, id);
}

export async function createAcpRecord(
  panelHome: string,
  projectPath: string,
  provider: AcpAgentProvider,
  options?: { id?: string; source?: string; title?: string }
): Promise<AcpSessionRecord> {
  const now = Date.now();
  const record: AcpSessionRecord = {
    id: options?.id?.trim() || crypto.randomUUID(),
    title: options?.title || "New ACP Chat",
    projectPath,
    provider,
    createdAt: now,
    updatedAt: now,
    messageCount: 0,
    ...(options?.source ? { source: options.source } : {})
  };
  await insertAcpSessionRecord(panelHome, record);
  await mirrorAcpRecordToCatalog(panelHome, record, { unarchiveProject: true });
  return record;
}

export async function updateAcpRecord(panelHome: string, record: AcpSessionRecord): Promise<void> {
  await updateAcpSessionRecord(panelHome, record);
  await mirrorAcpRecordToCatalog(panelHome, record);
}

export async function deleteAcpRecord(panelHome: string, chatId: string): Promise<void> {
  await deleteAcpSessionRecord(panelHome, chatId);
  try {
    await deleteAcpSessionFromCatalog(catalogDbPath(panelHome), chatId);
  } catch {
    /* ignore */
  }
}

async function mirrorAcpRecordToCatalog(
  panelHome: string,
  record: AcpSessionRecord,
  options?: { unarchiveProject?: boolean }
): Promise<void> {
  try {
    const dbPath = catalogDbPath(panelHome);
    await ensureExtensionCatalogSchema(dbPath);
    await upsertAcpSessionInCatalog(dbPath, panelHome, {
      id: record.id,
      title: record.title,
      projectPath: record.projectPath,
      acpProvider: record.provider,
      updatedAt: record.updatedAt,
      messageCount: record.messageCount,
      model: record.provider,
      source: record.source || "acp"
    });
    if (options?.unarchiveProject) {
      await unarchiveProjectForPathIfArchived(dbPath, record.projectPath);
      await reconcileProjectsFromSessions(dbPath);
    }
  } catch {
    // Dual-write must not break ACP chat; session sync backfills catalog.
  }
}

export async function loadAcpMessages(panelHome: string, sessionId: string): Promise<AcpChatMessage[]> {
  return loadAcpThreadMessages<AcpChatMessage>(panelHome, sessionId);
}

export async function appendAcpMessage(
  panelHome: string,
  sessionId: string,
  message: AcpChatMessage
): Promise<void> {
  await appendAcpThreadMessage(panelHome, sessionId, message);
}

export async function removeAcpMessage(
  panelHome: string,
  sessionId: string,
  messageId: string
): Promise<void> {
  await deleteAcpThreadMessage(panelHome, sessionId, messageId);
}

export function acpAttachmentPath(
  chatId: string,
  messageId: string,
  attachmentId: string,
  ext: string
): string {
  return path.join("acp", "attachments", chatId, messageId, `${attachmentId}.${ext}`);
}

export function mimeTypeToExtension(mimeType: string): string | undefined {
  switch (mimeType) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    default:
      return undefined;
  }
}

export function validateIncomingImages(images: IncomingAcpImage[]): string | undefined {
  if (images.length > ACP_MAX_IMAGES_PER_MESSAGE) {
    return `At most ${ACP_MAX_IMAGES_PER_MESSAGE} images per message.`;
  }
  for (const image of images) {
    if (!ACP_ALLOWED_IMAGE_MIME_TYPES.has(image.mimeType)) {
      return `Unsupported image type: ${image.mimeType}`;
    }
    const bytes = estimateBase64Bytes(image.data);
    if (bytes > ACP_MAX_IMAGE_BYTES) {
      return `Image "${image.fileName}" exceeds the 5 MB limit.`;
    }
  }
  return undefined;
}

export async function saveAcpImageAttachments(
  panelHome: string,
  chatId: string,
  messageId: string,
  images: IncomingAcpImage[]
): Promise<AcpImageAttachment[]> {
  const saved: AcpImageAttachment[] = [];
  for (const image of images) {
    const ext = mimeTypeToExtension(image.mimeType);
    if (!ext) {
      throw new Error(`Unsupported image type: ${image.mimeType}`);
    }
    const id = crypto.randomUUID();
    const storagePath = acpAttachmentPath(chatId, messageId, id, ext);
    const absolutePath = path.join(panelHome, storagePath);
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, Buffer.from(image.data, "base64"));
    saved.push({
      id,
      mimeType: image.mimeType,
      fileName: image.fileName,
      storagePath
    });
  }
  return saved;
}

export async function readAcpImageBase64(
  panelHome: string,
  attachment: AcpImageAttachment
): Promise<string> {
  const absolutePath = path.join(panelHome, attachment.storagePath);
  const buffer = await fs.readFile(absolutePath);
  return buffer.toString("base64");
}

function estimateBase64Bytes(data: string): number {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - padding;
}
