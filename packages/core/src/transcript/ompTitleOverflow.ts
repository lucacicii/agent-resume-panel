import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export const OMP_TITLE_SLOT_BYTES = 256;
const SESSION_HEADER_PREFIX = '{"type":"session","version":3,';

export interface OmpTitleSlotInput {
  title: string;
  source?: "auto" | "user";
  updatedAt: string;
}

function parseJsonRecord(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function formatOmpTitleSlotLine(
  title: string,
  source: "auto" | "user" | undefined,
  updatedAt: string,
  pad: string
): string {
  const record = source
    ? { type: "title", v: 1, title, source, updatedAt, pad }
    : { type: "title", v: 1, title, updatedAt, pad };
  return `${JSON.stringify(record)}\n`;
}

function truncateOmpTitleForSlot(
  title: string,
  source: "auto" | "user" | undefined,
  updatedAt: string
): string {
  const chars = Array.from(title);
  let low = 0;
  let high = chars.length;
  let best = "";
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const candidate = chars.slice(0, mid).join("");
    if (Buffer.byteLength(formatOmpTitleSlotLine(candidate, source, updatedAt, ""), "utf8") <= OMP_TITLE_SLOT_BYTES) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/**
 * Serialize an OMP v1 fixed-width session title slot line (strictly 256 UTF-8 bytes
 * including the trailing `\n`), matching omp's `session-title-slot.ts` wire contract.
 */
export function serializeOmpTitleSlot(input: OmpTitleSlotInput): string {
  const source = input.source === "auto" || input.source === "user" ? input.source : undefined;
  const updatedAt = input.updatedAt;
  const truncated = truncateOmpTitleForSlot(input.title, source, updatedAt);
  const baseLine = formatOmpTitleSlotLine(truncated, source, updatedAt, "");
  const padBytes = OMP_TITLE_SLOT_BYTES - Buffer.byteLength(baseLine, "utf8");
  if (padBytes < 0) {
    throw new Error("OMP session title slot metadata exceeds fixed slot size.");
  }
  const line = formatOmpTitleSlotLine(truncated, source, updatedAt, " ".repeat(padBytes));
  if (Buffer.byteLength(line, "utf8") !== OMP_TITLE_SLOT_BYTES) {
    throw new Error("OMP session title slot serialization failed to produce fixed-width output.");
  }
  return line;
}

/**
 * Normalize a non-256-byte OMP v1 title slot line back to the exact 256-byte fixed slot
 * so omp's in-place offset-0 title update cannot overwrite line 2 or leave trailing garbage.
 */
export function normalizeOmpTitleSlotContent(raw: string): string | undefined {
  const firstBreak = raw.indexOf("\n");
  if (firstBreak < 0) return undefined;
  const rawFirst = raw.slice(0, firstBreak);
  const firstLineWithLf = raw.slice(0, firstBreak + 1);
  const hasCrlf = rawFirst.endsWith("\r");
  const cleanFirst = hasCrlf ? rawFirst.slice(0, -1) : rawFirst;
  const parsed = parseJsonRecord(cleanFirst);
  if (
    parsed?.type !== "title" ||
    parsed.v !== 1 ||
    typeof parsed.title !== "string" ||
    typeof parsed.updatedAt !== "string" ||
    typeof parsed.pad !== "string"
  ) {
    return undefined;
  }
  if (!hasCrlf && Buffer.byteLength(firstLineWithLf, "utf8") === OMP_TITLE_SLOT_BYTES) {
    return undefined;
  }
  const source = parsed.source === "auto" || parsed.source === "user" ? parsed.source : undefined;
  const normalizedLine = serializeOmpTitleSlot({
    title: parsed.title,
    source,
    updatedAt: parsed.updatedAt
  });
  return normalizedLine + raw.slice(firstBreak + 1);
}

/**
 * Repair OMP JSONL files where a shrunk/mismatched title slot caused omp's in-place
 * 256-byte write to eat the beginning of the session header on line 2
 * (e.g. `pe":"session","version":3,...` instead of `{"type":"session","version":3,...`).
 */
export function repairOmpTitleOverflowContent(raw: string): string | undefined {
  const firstBreak = raw.indexOf("\n");
  if (firstBreak < 0) return undefined;
  const secondStart = firstBreak + 1;
  const secondBreak = raw.indexOf("\n", secondStart);
  const rawSecond = raw.slice(secondStart, secondBreak < 0 ? raw.length : secondBreak);
  const second = rawSecond.replace(/\r$/, "");
  if (!second || parseJsonRecord(second)) return undefined;

  const first = parseJsonRecord(raw.slice(0, firstBreak).replace(/\r$/, ""));
  if (first?.type !== "title") return undefined;

  for (let missing = 1; missing < SESSION_HEADER_PREFIX.length; missing += 1) {
    const suffix = SESSION_HEADER_PREFIX.slice(missing);
    if (!second.startsWith(suffix)) continue;
    const candidate = SESSION_HEADER_PREFIX.slice(0, missing) + second;
    const header = parseJsonRecord(candidate);
    if (
      header?.type === "session" &&
      typeof header.version === "number" &&
      typeof header.id === "string" &&
      header.id.length > 0
    ) {
      const tail = secondBreak < 0 ? "" : raw.slice(secondBreak);
      return raw.slice(0, secondStart) + candidate + (rawSecond.endsWith("\r") ? "\r" : "") + tail;
    }
  }
  return undefined;
}

async function writeFileAtomicallyPreservingTimes(filePath: string, content: string): Promise<void> {
  const stat = await fs.stat(filePath);
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomUUID()}`
  );
  try {
    await fs.writeFile(tmpPath, content, { encoding: "utf8", mode: stat.mode });
    try {
      await fs.utimes(tmpPath, stat.atime, stat.mtime);
    } catch {
      // Keep repaired content even if original times cannot be applied on tmp.
    }
    await fs.rename(tmpPath, filePath);
    try {
      await fs.utimes(filePath, stat.atime, stat.mtime);
    } catch {
      // Keep the repaired content even if the original times cannot be restored.
    }
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

/** Repair an omp session JSONL on disk atomically and preserve atime/mtime. Returns the repaired text when changed. */
export async function repairOmpTitleOverflowFile(
  filePath: string,
  currentRaw?: string
): Promise<string | undefined> {
  const raw = currentRaw ?? (await fs.readFile(filePath, "utf8"));
  const repaired = repairOmpTitleOverflowContent(raw);
  if (repaired === undefined) return undefined;
  await writeFileAtomicallyPreservingTimes(filePath, repaired);
  return repaired;
}

/**
 * Repair any truncated session header and normalize any non-256-byte title slot on disk.
 * Safe to run right before resuming an OMP session so omp's offset-0 title write cannot corrupt line 2.
 */
export async function repairAndNormalizeOmpSessionFile(
  filePath: string,
  currentRaw?: string
): Promise<string | undefined> {
  const raw = currentRaw ?? (await fs.readFile(filePath, "utf8"));
  const repaired = repairOmpTitleOverflowContent(raw);
  const afterRepair = repaired ?? raw;
  const normalized = normalizeOmpTitleSlotContent(afterRepair);
  const finalContent = normalized ?? repaired;
  if (finalContent === undefined) return undefined;
  await writeFileAtomicallyPreservingTimes(filePath, finalContent);
  return finalContent;
}
