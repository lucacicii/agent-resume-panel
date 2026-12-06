import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isNodeError } from "../jsonl";

const DIR_WALK_CONCURRENCY = 16;

async function runBounded<T>(items: readonly T[], worker: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) {
    return;
  }
  let nextIndex = 0;
  const count = Math.min(DIR_WALK_CONCURRENCY, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex++;
        await worker(items[idx]);
      }
    })
  );
}

async function readDirEntries(dir: string): Promise<import("node:fs").Dirent[] | undefined> {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

export async function listJsonlFiles(root: string): Promise<string[]> {
  const output: string[] = [];

  async function visit(dir: string): Promise<void> {
    const entries = await readDirEntries(dir);
    if (!entries) {
      return;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        output.push(fullPath);
      }
    }
    // Recurse with bounded concurrency to stay fast without risking EMFILE on huge trees.
    await runBounded(subdirs, visit);
  }

  await visit(root);
  return output;
}

export async function findFilesByName(
  root: string,
  fileName: string,
  maxDepth = 8
): Promise<string[]> {
  const output: string[] = [];

  async function visit(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) {
      return;
    }
    const entries = await readDirEntries(dir);
    if (!entries) {
      return;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(fullPath);
      } else if (entry.isFile() && entry.name === fileName) {
        output.push(fullPath);
      }
    }
    await runBounded(subdirs, (sub) => visit(sub, depth + 1));
  }

  await visit(root, 0);
  return output;
}

export async function findFilesBySuffix(
  root: string,
  nameSuffix: string,
  maxDepth = 8
): Promise<string[]> {
  const output: string[] = [];

  async function visit(dir: string, depth: number): Promise<void> {
    if (depth > maxDepth) {
      return;
    }
    const entries = await readDirEntries(dir);
    if (!entries) {
      return;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(nameSuffix)) {
        output.push(fullPath);
      }
    }
    await runBounded(subdirs, (sub) => visit(sub, depth + 1));
  }

  await visit(root, 0);
  return output;
}
