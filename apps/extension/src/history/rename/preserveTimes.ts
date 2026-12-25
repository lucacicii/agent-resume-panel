import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

/** Return a non-negative integer timestamp from a session's updatedAt, or 0 if unset. */
export function preservedTimestampMs(updatedAt?: number): number {
  return typeof updatedAt === "number" && Number.isFinite(updatedAt) && updatedAt > 0
    ? Math.floor(updatedAt)
    : 0;
}

/** Atomically write file contents via sibling temp file + rename while restoring prior atime and mtime. */
export async function writeFilePreservingMtime(filePath: string, content: string): Promise<void> {
  const stat = await fs.stat(filePath);
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomUUID()}`
  );
  try {
    await fs.writeFile(tmpPath, content, { encoding: "utf8", mode: stat.mode });
    await fs.utimes(tmpPath, stat.atime, stat.mtime).catch(() => {});
    await fs.rename(tmpPath, filePath);
    await fs.utimes(filePath, stat.atime, stat.mtime).catch(() => {});
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

/** Write a fixed-width buffer in place at a byte offset without changing the inode, preserving atime and mtime. */
export async function writeBufferAtOffsetPreservingMtime(
  filePath: string,
  buffer: Buffer,
  offset: number
): Promise<void> {
  const stat = await fs.stat(filePath);
  const handle = await fs.open(filePath, "r+");
  try {
    let written = 0;
    while (written < buffer.length) {
      const result = await handle.write(buffer, written, buffer.length - written, offset + written);
      if (result.bytesWritten === 0) {
        throw new Error(`Short in-place write to ${filePath}`);
      }
      written += result.bytesWritten;
    }
  } finally {
    await handle.close();
  }
  await fs.utimes(filePath, stat.atime, stat.mtime).catch(() => {});
}

/** Append text to a file without rewriting existing bytes, preserving atime and mtime. */
export async function appendFilePreservingMtime(filePath: string, chunk: string): Promise<void> {
  const stat = await fs.stat(filePath);
  await fs.appendFile(filePath, chunk, "utf8");
  await fs.utimes(filePath, stat.atime, stat.mtime).catch(() => {});
}
