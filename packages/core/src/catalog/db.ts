import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { escapeSqlLiteral, runSqlite, runSqliteReadOnlyJson } from "../sqlite";
import {
  AUTO_RENAME_STATE_SCHEMA_SQL,
  EXTENSION_MIGRATION_SQL,
  EXTENSION_SCHEMA_SQL,
  NOTE_ARCHIVE_SCHEMA_SQL
} from "./extensionSchema";
import {
  PROJECTS_SCHEMA_SIGNATURE_SOURCE,
  ensureProjectsCatalogSchema,
  markProjectsSchemaReady,
  resetProjectsSchemaCache
} from "./projects";

const EXTENSION_CATALOG_SCHEMA_META_KEY = "extension_catalog_schema_version";
// Derived automatically from all schema/migration SQL definitions so any future
// table/column addition invalidates the fast-path without manual version bumps.
const EXTENSION_CATALOG_SCHEMA_VERSION = createHash("sha256")
  .update(EXTENSION_SCHEMA_SQL)
  .update("\0")
  .update(EXTENSION_MIGRATION_SQL)
  .update("\0")
  .update(NOTE_ARCHIVE_SCHEMA_SQL)
  .update("\0")
  .update(AUTO_RENAME_STATE_SCHEMA_SQL)
  .update("\0")
  .update(PROJECTS_SCHEMA_SIGNATURE_SOURCE)
  .digest("hex")
  .slice(0, 16);

async function runIdempotentStatements(dbPath: string, sql: string): Promise<void> {
  for (const statement of sql.split(";").map((item) => item.trim()).filter(Boolean)) {
    try {
      await runSqlite(dbPath, `${statement};`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("duplicate column name") ||
        message.includes("already exists") ||
        message.includes("no such table") ||
        message.includes("no such column")
      ) {
        continue;
      }
      throw error;
    }
  }
}

async function ensureWalMode(dbPath: string): Promise<void> {
  try {
    await runSqlite(dbPath, "PRAGMA journal_mode=WAL;");
  } catch {
    // ignore if filesystem disallows WAL
  }
}

const extensionCatalogInFlight = new Map<string, Promise<void>>();
const verifiedExtensionCatalogPaths = new Set<string>();

export function resetCatalogSchemaCache(): void {
  extensionCatalogInFlight.clear();
  verifiedExtensionCatalogPaths.clear();
  resetProjectsSchemaCache();
}

async function hasCurrentCatalogSchemaVersion(target: string): Promise<boolean> {
  try {
    await fs.access(target);
  } catch {
    return false;
  }
  try {
    const rows = await runSqliteReadOnlyJson<{ value?: string }>(
      target,
      `SELECT value FROM catalog_meta WHERE key = '${EXTENSION_CATALOG_SCHEMA_META_KEY}' LIMIT 1;`
    );
    return rows[0]?.value === EXTENSION_CATALOG_SCHEMA_VERSION;
  } catch {
    return false;
  }
}

/** VS Code extension catalog tables. */
export async function ensureExtensionCatalogSchema(dbPath: string): Promise<void> {
  const target = path.resolve(dbPath);
  if (verifiedExtensionCatalogPaths.has(target)) {
    return;
  }
  const existing = extensionCatalogInFlight.get(target);
  if (existing) {
    return existing;
  }

  const task = (async () => {
    if (await hasCurrentCatalogSchemaVersion(target)) {
      markProjectsSchemaReady(target);
      verifiedExtensionCatalogPaths.add(target);
      return;
    }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await ensureWalMode(target);
    await runIdempotentStatements(target, EXTENSION_SCHEMA_SQL);
    await runIdempotentStatements(target, EXTENSION_MIGRATION_SQL);
    await runIdempotentStatements(target, NOTE_ARCHIVE_SCHEMA_SQL);
    await runIdempotentStatements(target, AUTO_RENAME_STATE_SCHEMA_SQL);
    await ensureProjectsCatalogSchema(target);
    await runSqlite(
      target,
      `INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('${escapeSqlLiteral(EXTENSION_CATALOG_SCHEMA_META_KEY)}', '${escapeSqlLiteral(EXTENSION_CATALOG_SCHEMA_VERSION)}');`
    );
    verifiedExtensionCatalogPaths.add(target);
  })().finally(() => {
    extensionCatalogInFlight.delete(target);
  });

  extensionCatalogInFlight.set(target, task);
  return task;
}
