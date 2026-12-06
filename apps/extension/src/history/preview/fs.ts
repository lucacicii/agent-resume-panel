import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isNodeError } from "../jsonl";

const DIR_WALK_CONCURRENCY = 16;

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

/**
 * Walk a directory tree with a single global concurrency bound across all depths
 * so wide/deep trees never multiply concurrency (e.g. 16^depth) or hit EMFILE.
 */
async function walkTreeBounded(
  root: string,
  maxDepth: number,
  onFile: (fullPath: string, name: string) => void
): Promise<void> {
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  let active = 0;
  let firstError: unknown;

  await new Promise<void>((resolve, reject) => {
    const pump = (): void => {
      if (firstError !== undefined) {
        if (active === 0) {
          reject(firstError);
        }
        return;
      }
      while (active < DIR_WALK_CONCURRENCY && queue.length > 0) {
        const item = queue.pop()!;
        if (item.depth > maxDepth) {
          continue;
        }
        active++;
        void readDirEntries(item.dir)
          .then((entries) => {
            if (firstError === undefined && entries) {
              for (const entry of entries) {
                const fullPath = path.join(item.dir, entry.name);
                if (entry.isDirectory()) {
                  if (item.depth + 1 <= maxDepth) {
                    queue.push({ dir: fullPath, depth: item.depth + 1 });
                  }
                } else if (entry.isFile()) {
                  onFile(fullPath, entry.name);
                }
              }
            }
          })
          .catch((error) => {
            if (firstError === undefined) {
              firstError = error;
            }
          })
          .finally(() => {
            active--;
            pump();
          });
      }
      if (active === 0 && queue.length === 0) {
        if (firstError !== undefined) {
          reject(firstError);
        } else {
          resolve();
        }
      }
    };
    pump();
  });
}

export async function listJsonlFiles(root: string): Promise<string[]> {
  const output: string[] = [];
  await walkTreeBounded(root, Number.POSITIVE_INFINITY, (fullPath, name) => {
    if (name.endsWith(".jsonl")) {
      output.push(fullPath);
    }
  });
  return output;
}

export async function findFilesByName(
  root: string,
  fileName: string,
  maxDepth = 8
): Promise<string[]> {
  const output: string[] = [];
  await walkTreeBounded(root, maxDepth, (fullPath, name) => {
    if (name === fileName) {
      output.push(fullPath);
    }
  });
  return output;
}

export async function findFilesBySuffix(
  root: string,
  nameSuffix: string,
  maxDepth = 8
): Promise<string[]> {
  const output: string[] = [];
  await walkTreeBounded(root, maxDepth, (fullPath, name) => {
    if (name.endsWith(nameSuffix)) {
      output.push(fullPath);
    }
  });
  return output;
}
