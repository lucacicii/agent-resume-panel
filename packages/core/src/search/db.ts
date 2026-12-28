import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { escapeSqlLiteral, runSqlite, runSqliteJson, runSqliteJsonRaw, runSqliteReadOnlyJson, runSqliteTransaction } from "../sqlite";
import type { SearchDocMetaUpdateInput, SearchDocRowInput, SearchIndexMeta } from "./types";

export const SEARCH_SCHEMA_VERSION = "4";
const SQLITE_BUSY_TIMEOUT_MS = 15_000;
const READ_CONN_IDLE_MS = 5_000;
const FTS_OPTIMIZE_MUTATION_THRESHOLD = 500;
const FTS_OPTIMIZE_SINGLE_BATCH_THRESHOLD = 200;

type NodeDatabaseSyncType = {
  new (
    location: string,
    options?: { readOnly?: boolean; open?: boolean; enableForeignKeyConstraints?: boolean }
  ): {
    exec(sql: string): void;
    prepare(sql: string): {
      all(...params: unknown[]): unknown[];
      get(...params: unknown[]): unknown;
      run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    };
    close(): void;
  };
};

let NodeDatabaseSync: NodeDatabaseSyncType | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeSqlite = require("node:sqlite");
  if (typeof nodeSqlite?.DatabaseSync === "function") {
    NodeDatabaseSync = nodeSqlite.DatabaseSync;
  }
} catch {
  NodeDatabaseSync = null;
}

interface FileIdentity {
  ino: bigint;
  dev: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
}

interface CachedReadConnection extends FileIdentity {
  db: InstanceType<NodeDatabaseSyncType>;
  timer?: ReturnType<typeof setTimeout>;
}

function statFileIdentity(resolved: string): FileIdentity | undefined {
  try {
    const st = fsSync.statSync(resolved, { bigint: true });
    return {
      ino: st.ino,
      dev: st.dev,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      size: st.size
    };
  } catch {
    return undefined;
  }
}

function sameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return (
    a.ino === b.ino &&
    a.dev === b.dev &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.size === b.size
  );
}

/**
 * Prepared-statement cache for read connections, keyed by SQL text. Entries
 * die with their connection (WeakMap), so idle-close and invalidation clean
 * up automatically.
 */
const readStmtCache = new WeakMap<
  InstanceType<NodeDatabaseSyncType>,
  Map<string, { all(...params: unknown[]): unknown[] }>
>();

const READ_STMT_CACHE_MAX = 128;

function prepareCachedRead(
  db: InstanceType<NodeDatabaseSyncType>,
  sql: string
): { all(...params: unknown[]): unknown[] } {
  let stmts = readStmtCache.get(db);
  if (!stmts) {
    stmts = new Map();
    readStmtCache.set(db, stmts);
  }
  let stmt = stmts.get(sql);
  if (!stmt) {
    if (stmts.size >= READ_STMT_CACHE_MAX) {
      stmts.clear();
    }
    stmt = db.prepare(sql);
    stmts.set(sql, stmt);
  }
  return stmt;
}

const ensuredIndexPaths = new Set<string>();
const indexWriteQueues = new Map<string, Promise<void>>();
const readConnections = new Map<string, CachedReadConnection>();

export const SEARCH_INDEX_DROP_SQL = `
DROP TRIGGER IF EXISTS search_docs_ai;
DROP TRIGGER IF EXISTS search_docs_ad;
DROP TRIGGER IF EXISTS search_docs_au;
DROP TRIGGER IF EXISTS search_docs_au_fts;
DROP TRIGGER IF EXISTS search_docs_au_cjk;
DROP TABLE IF EXISTS search_docs_fts;
DROP TABLE IF EXISTS search_docs_cjk_fts;
DROP TABLE IF EXISTS search_docs;
`;

export const SEARCH_INDEX_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS search_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS search_docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_type TEXT NOT NULL,
  doc_key TEXT NOT NULL UNIQUE,
  provider TEXT NOT NULL DEFAULT '',
  acp_provider TEXT NOT NULL DEFAULT '',
  item_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  native_title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  project_path TEXT NOT NULL DEFAULT '',
  project_id TEXT NOT NULL DEFAULT '',
  projects_text TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  gtd_status TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '',
  rel_md_path TEXT NOT NULL DEFAULT '',
  filename TEXT NOT NULL DEFAULT '',
  linked_session_key TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  body_len INTEGER NOT NULL DEFAULT 0,
  cjk_meta TEXT NOT NULL DEFAULT '',
  cjk_body TEXT NOT NULL DEFAULT '',
  last_assistant_snippet TEXT NOT NULL DEFAULT '',
  turn_count INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  panel_archived INTEGER NOT NULL DEFAULT 0,
  meta_sig TEXT NOT NULL DEFAULT '',
  body_sig TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_search_docs_type_updated ON search_docs(doc_type, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_search_docs_type_panel_archived ON search_docs(doc_type, panel_archived, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_search_docs_type_project ON search_docs(doc_type, project_path);
CREATE INDEX IF NOT EXISTS idx_search_docs_type_project_id ON search_docs(doc_type, project_id);
CREATE INDEX IF NOT EXISTS idx_search_docs_type_gtd ON search_docs(doc_type, gtd_status);
CREATE INDEX IF NOT EXISTS idx_search_docs_type_provider ON search_docs(doc_type, provider);
CREATE INDEX IF NOT EXISTS idx_search_docs_type_archived ON search_docs(doc_type, archived);
-- Covering index for the per-sync change-detection scan; avoids walking body blobs.
CREATE INDEX IF NOT EXISTS idx_search_docs_sig ON search_docs(doc_key, meta_sig, body_sig);

CREATE VIRTUAL TABLE IF NOT EXISTS search_docs_fts USING fts5(
  title,
  native_title,
  summary,
  project_path,
  branch,
  filename,
  body,
  content='search_docs',
  content_rowid='id',
  tokenize='trigram'
);

CREATE VIRTUAL TABLE IF NOT EXISTS search_docs_cjk_fts USING fts5(
  cjk_meta,
  cjk_body,
  content='search_docs',
  content_rowid='id',
  tokenize='unicode61',
  detail=column
);

CREATE TRIGGER IF NOT EXISTS search_docs_ai AFTER INSERT ON search_docs BEGIN
  INSERT INTO search_docs_fts(rowid, title, native_title, summary, project_path, branch, filename, body)
  VALUES (new.id, new.title, new.native_title, new.summary, new.project_path, new.branch, new.filename, new.body);
  INSERT INTO search_docs_cjk_fts(rowid, cjk_meta, cjk_body)
  VALUES (new.id, new.cjk_meta, new.cjk_body);
END;

CREATE TRIGGER IF NOT EXISTS search_docs_ad AFTER DELETE ON search_docs BEGIN
  INSERT INTO search_docs_fts(search_docs_fts, rowid, title, native_title, summary, project_path, branch, filename, body)
  VALUES ('delete', old.id, old.title, old.native_title, old.summary, old.project_path, old.branch, old.filename, old.body);
  INSERT INTO search_docs_cjk_fts(search_docs_cjk_fts, rowid, cjk_meta, cjk_body)
  VALUES ('delete', old.id, old.cjk_meta, old.cjk_body);
END;

CREATE TRIGGER IF NOT EXISTS search_docs_au_fts AFTER UPDATE ON search_docs
WHEN (
  old.title IS NOT new.title OR
  old.native_title IS NOT new.native_title OR
  old.summary IS NOT new.summary OR
  old.project_path IS NOT new.project_path OR
  old.branch IS NOT new.branch OR
  old.filename IS NOT new.filename OR
  old.body IS NOT new.body
)
BEGIN
  INSERT INTO search_docs_fts(search_docs_fts, rowid, title, native_title, summary, project_path, branch, filename, body)
  VALUES ('delete', old.id, old.title, old.native_title, old.summary, old.project_path, old.branch, old.filename, old.body);
  INSERT INTO search_docs_fts(rowid, title, native_title, summary, project_path, branch, filename, body)
  VALUES (new.id, new.title, new.native_title, new.summary, new.project_path, new.branch, new.filename, new.body);
END;

CREATE TRIGGER IF NOT EXISTS search_docs_au_cjk AFTER UPDATE ON search_docs
WHEN (
  old.cjk_meta IS NOT new.cjk_meta OR
  old.cjk_body IS NOT new.cjk_body
)
BEGIN
  INSERT INTO search_docs_cjk_fts(search_docs_cjk_fts, rowid, cjk_meta, cjk_body)
  VALUES ('delete', old.id, old.cjk_meta, old.cjk_body);
  INSERT INTO search_docs_cjk_fts(rowid, cjk_meta, cjk_body)
  VALUES (new.id, new.cjk_meta, new.cjk_body);
END;
`;

export function hasInProcessSqlite(): boolean {
  return NodeDatabaseSync !== null;
}

export function closeSearchReadConnections(indexDbPath?: string): void {
  if (indexDbPath) {
    const resolved = path.resolve(indexDbPath);
    const entry = readConnections.get(resolved);
    if (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      try {
        entry.db.close();
      } catch {
        // ignore close error
      }
      readConnections.delete(resolved);
    }
    return;
  }
  for (const [key, entry] of readConnections.entries()) {
    if (entry.timer) clearTimeout(entry.timer);
    try {
      entry.db.close();
    } catch {
      // ignore close error
    }
    readConnections.delete(key);
  }
}

export function resetSearchIndexSchemaCache(indexDbPath?: string): void {
  closeSearchReadConnections(indexDbPath);
  if (indexDbPath) {
    const resolved = path.resolve(indexDbPath);
    dropWriteConnection(resolved);
    ensuredIndexPaths.delete(resolved);
  } else {
    for (const key of [...writeConnections.keys()]) {
      dropWriteConnection(key);
    }
    ensuredIndexPaths.clear();
  }
}

export async function readSearchIndexMeta(indexDbPath: string): Promise<SearchIndexMeta> {
  const resolved = path.resolve(indexDbPath);
  if (!statFileIdentity(resolved)) {
    return {};
  }
  try {
    const rows = await runSearchRead(resolved, async (db) => {
      if (db) {
        return prepareCachedRead(
          db,
          "SELECT key, value FROM search_meta WHERE key IN ('schema_version', 'last_synced_at_ms', 'last_catalog_mtime_ms');"
        ).all() as Array<{ key?: string; value?: string }>;
      }
      return runSqliteReadOnlyJson<{ key?: string; value?: string }>(
        resolved,
        "SELECT key, value FROM search_meta WHERE key IN ('schema_version', 'last_synced_at_ms', 'last_catalog_mtime_ms');"
      );
    });
    const out: SearchIndexMeta = {};
    for (const row of rows) {
      if (row.key === "schema_version" && typeof row.value === "string") {
        out.schemaVersion = row.value;
      } else if (row.key === "last_synced_at_ms") {
        const n = Number(row.value);
        if (Number.isFinite(n) && n > 0) out.lastSyncedAtMs = Math.floor(n);
      } else if (row.key === "last_catalog_mtime_ms") {
        const n = Number(row.value);
        if (Number.isFinite(n) && n > 0) out.lastCatalogMtimeMs = Math.floor(n);
      }
    }
    return out;
  } catch {
    return {};
  }
}

export async function getIndexedSessionTurnCount(
  indexDbPath: string,
  docKey: string,
  expectedBodySig: string
): Promise<number | undefined> {
  if (!expectedBodySig) return undefined;
  const resolved = path.resolve(indexDbPath);
  if (!statFileIdentity(resolved)) return undefined;
  try {
    const rows = await runSearchRead(resolved, async (db) => {
      if (db) {
        return prepareCachedRead(
          db,
          "SELECT turn_count FROM search_docs WHERE doc_key = ? AND body_sig = ? LIMIT 1;"
        ).all(docKey, expectedBodySig) as Array<{ turn_count?: number }>;
      }
      return runSqliteReadOnlyJson<{ turn_count?: number }>(
        resolved,
        `SELECT turn_count FROM search_docs WHERE doc_key = ${sqlText(docKey)} AND body_sig = ${sqlText(expectedBodySig)} LIMIT 1;`
      );
    });
    const raw = rows[0]?.turn_count;
    return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : undefined;
  } catch {
    return undefined;
  }
}

export async function ensureSearchIndexSchema(indexDbPath: string): Promise<void> {
  const resolved = path.resolve(indexDbPath);
  if (ensuredIndexPaths.has(resolved)) {
    return;
  }
  // Read-only fast path: skip DDL and write locks when the on-disk DB already
  // matches SEARCH_SCHEMA_VERSION.
  const existingMeta = await readSearchIndexMeta(resolved);
  if (existingMeta.schemaVersion === SEARCH_SCHEMA_VERSION) {
    ensuredIndexPaths.add(resolved);
    return;
  }

  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await runSearchWrite(resolved, async (db) => {
    if (db) {
      let existingVersion: string | undefined;
      try {
        const row = db
          .prepare("SELECT value FROM search_meta WHERE key = 'schema_version'")
          .get() as { value?: string } | undefined;
        existingVersion = row?.value;
      } catch {
        existingVersion = undefined;
      }

      if (existingVersion === SEARCH_SCHEMA_VERSION) {
        return;
      }

      const upgraded = existingVersion !== undefined;
      closeSearchReadConnections(resolved);
      db.exec(SEARCH_INDEX_DROP_SQL);
      if (upgraded) {
        // Reclaim stale FTS5 segment/freelist bloat immediately while tables are dropped.
        try {
          db.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;");
        } catch {
          // ignore if VACUUM is disallowed
        }
      } else {
        try {
          db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
        } catch {
          // ignore
        }
      }

      db.exec(SEARCH_INDEX_SCHEMA_SQL);
      db.prepare("INSERT OR REPLACE INTO search_meta(key, value) VALUES (?, ?)").run(
        "schema_version",
        SEARCH_SCHEMA_VERSION
      );
      db.prepare("DELETE FROM search_meta WHERE key IN ('last_synced_at_ms', 'last_catalog_mtime_ms', 'mutations_since_optimize')").run();
      return;
    }

    let existingVersion: string | undefined;
    try {
      const rows = await runSqliteJson<{ value?: string }>(
        resolved,
        "SELECT value FROM search_meta WHERE key = 'schema_version';"
      );
      existingVersion = rows[0]?.value;
    } catch {
      existingVersion = undefined;
    }

    if (existingVersion === SEARCH_SCHEMA_VERSION) {
      return;
    }

    await runSqlite(resolved, SEARCH_INDEX_DROP_SQL);
    try {
      await runSqlite(
        resolved,
        existingVersion !== undefined
          ? "PRAGMA auto_vacuum = INCREMENTAL;\nVACUUM;"
          : "PRAGMA auto_vacuum = INCREMENTAL;"
      );
    } catch {
      // Best-effort reclaim; never block schema creation if VACUUM is disallowed.
    }
    await runSqlite(
      resolved,
      `${SEARCH_INDEX_SCHEMA_SQL}\nINSERT OR REPLACE INTO search_meta(key, value) VALUES ('schema_version', '${SEARCH_SCHEMA_VERSION}');\nDELETE FROM search_meta WHERE key IN ('last_synced_at_ms', 'last_catalog_mtime_ms', 'mutations_since_optimize');`
    );
  });
  ensuredIndexPaths.add(resolved);
}

function acquireCachedReadDb(resolved: string): InstanceType<NodeDatabaseSyncType> | null {
  if (!NodeDatabaseSync) {
    return null;
  }

  const st = statFileIdentity(resolved);
  if (!st) {
    closeSearchReadConnections(resolved);
    return null;
  }

  const existing = readConnections.get(resolved);
  if (existing && sameFileIdentity(existing, st)) {
    scheduleIdleClose(resolved, existing);
    return existing.db;
  }

  if (existing) {
    closeSearchReadConnections(resolved);
  }

  const db = new NodeDatabaseSync(resolved, { readOnly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}; PRAGMA query_only = ON;`);
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close error
    }
    throw err;
  }
  const entry: CachedReadConnection = { db, ...st };
  scheduleIdleClose(resolved, entry);
  readConnections.set(resolved, entry);
  return db;
}

function scheduleIdleClose(resolved: string, entry: CachedReadConnection): void {
  if (entry.timer) {
    clearTimeout(entry.timer);
  }
  entry.timer = setTimeout(() => {
    const current = readConnections.get(resolved);
    if (current === entry) {
      closeSearchReadConnections(resolved);
    }
  }, READ_CONN_IDLE_MS);
  entry.timer.unref?.();
}

function isSchemaOrStaleDbError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /SQLITE_SCHEMA|no such table|no such column|database schema has changed|readonly database/i.test(msg);
}

export async function runSearchRead<T>(
  indexDbPath: string,
  operation: (db: InstanceType<NodeDatabaseSyncType> | null) => T | Promise<T>
): Promise<T> {
  const resolved = path.resolve(indexDbPath);
  if (NodeDatabaseSync) {
    const db = acquireCachedReadDb(resolved);
    if (db) {
      try {
        return await operation(db);
      } catch (err) {
        if (!isSchemaOrStaleDbError(err)) {
          throw err;
        }
        closeSearchReadConnections(resolved);
        const reopened = acquireCachedReadDb(resolved);
        if (!reopened) {
          throw err;
        }
        return await operation(reopened);
      }
    }
  }
  return operation(null);
}

/** Persistent write connections (one per index file), invalidated by inode/mtime/ctime/size change and idle-closed. */
interface CachedWriteConnection extends FileIdentity {
  db: InstanceType<NodeDatabaseSyncType>;
  walIdentity?: FileIdentity;
  timer?: ReturnType<typeof setTimeout>;
}

const writeConnections = new Map<string, CachedWriteConnection>();

function scheduleWriteIdleClose(resolved: string, entry: CachedWriteConnection): void {
  if (entry.timer) {
    clearTimeout(entry.timer);
  }
  entry.timer = setTimeout(() => {
    if (writeConnections.get(resolved) === entry) {
      dropWriteConnection(resolved);
    }
  }, READ_CONN_IDLE_MS);
  entry.timer.unref?.();
}

function refreshWriteIdentity(resolved: string, db: InstanceType<NodeDatabaseSyncType>): void {
  const existing = writeConnections.get(resolved);
  if (!existing || existing.db !== db) {
    return;
  }
  const next = statFileIdentity(resolved);
  if (next && next.ino === existing.ino && next.dev === existing.dev) {
    existing.mtimeNs = next.mtimeNs;
    existing.ctimeNs = next.ctimeNs;
    existing.size = next.size;
  }
  const walSt = statFileIdentity(`${resolved}-wal`);
  if (walSt) {
    existing.walIdentity = walSt;
  }
  scheduleWriteIdleClose(resolved, existing);
}

function acquireWriteDb(resolved: string): InstanceType<NodeDatabaseSyncType> | null {
  if (!NodeDatabaseSync) {
    return null;
  }
  const st = statFileIdentity(resolved);

  const existing = writeConnections.get(resolved);
  if (existing && st && sameFileIdentity(existing, st)) {
    scheduleWriteIdleClose(resolved, existing);
    return existing.db;
  }
  if (existing) {
    const currentWalSt = statFileIdentity(`${resolved}-wal`);
    const sameInode = Boolean(st) && existing.ino === st!.ino && existing.dev === st!.dev;
    const walStillIntact =
      sameInode &&
      currentWalSt !== undefined &&
      (existing.walIdentity === undefined ||
        (currentWalSt.ino === existing.walIdentity.ino && currentWalSt.dev === existing.walIdentity.dev));
    if (walStillIntact && st) {
      existing.mtimeNs = st.mtimeNs;
      existing.ctimeNs = st.ctimeNs;
      existing.size = st.size;
      existing.walIdentity = currentWalSt;
      scheduleWriteIdleClose(resolved, existing);
      return existing.db;
    }
    const inPlaceRestoreAfterWalRemoval =
      sameInode && existing.walIdentity !== undefined && currentWalSt === undefined;
    let snapshot: Buffer | undefined;
    if (inPlaceRestoreAfterWalRemoval) {
      try {
        snapshot = fsSync.readFileSync(resolved);
      } catch {
        snapshot = undefined;
      }
    }
    dropWriteConnection(resolved);
    if (snapshot) {
      const afterClose = statFileIdentity(resolved);
      if (!afterClose || !sameFileIdentity(st!, afterClose)) {
        try {
          fsSync.writeFileSync(resolved, snapshot);
          fsSync.rmSync(`${resolved}-wal`, { force: true });
          fsSync.rmSync(`${resolved}-shm`, { force: true });
        } catch {
          // best effort
        }
      }
    }
  }

  const db = new NodeDatabaseSync(resolved);
  try {
    db.exec(
      `PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -16000;`
    );
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close error
    }
    throw err;
  }
  const identity = statFileIdentity(resolved) ?? st;
  if (identity) {
    const walIdentity = statFileIdentity(`${resolved}-wal`);
    const entry: CachedWriteConnection = { db, ...identity, walIdentity };
    scheduleWriteIdleClose(resolved, entry);
    writeConnections.set(resolved, entry);
  }
  return db;
}

function dropWriteConnection(resolved: string): void {
  const existing = writeConnections.get(resolved);
  if (existing) {
    if (existing.timer) {
      clearTimeout(existing.timer);
      existing.timer = undefined;
    }
    writeConnections.delete(resolved);
    try {
      existing.db.close();
    } catch {
      // ignore close error
    }
  }
}

export async function runSearchWrite<T>(
  indexDbPath: string,
  operation: (db: InstanceType<NodeDatabaseSyncType> | null) => T | Promise<T>
): Promise<T> {
  const resolved = path.resolve(indexDbPath);
  const previous = indexWriteQueues.get(resolved) || Promise.resolve();
  const task = previous.then(async () => {
    if (NodeDatabaseSync) {
      const db = acquireWriteDb(resolved);
      if (db) {
        try {
          const result = await operation(db);
          refreshWriteIdentity(resolved, db);
          return result;
        } catch (err) {
          // Always discard the handle on error so an aborted transaction or broken
          // connection state can never poison later operations.
          dropWriteConnection(resolved);
          if (!isSchemaOrStaleDbError(err)) {
            throw err;
          }
          // Stale schema/connection: reopen once and retry.
          const reopened = acquireWriteDb(resolved);
          if (!reopened) {
            throw err;
          }
          try {
            const result = await operation(reopened);
            refreshWriteIdentity(resolved, reopened);
            return result;
          } catch (retryErr) {
            dropWriteConnection(resolved);
            throw retryErr;
          }
        }
      }
    }
    return operation(null);
  });
  indexWriteQueues.set(
    resolved,
    task.then(
      () => undefined,
      () => undefined
    )
  );
  return task;
}

export async function querySearchSql<T>(
  indexDbPath: string,
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  return runSearchRead(indexDbPath, async (db) => {
    if (db) {
      const rows = prepareCachedRead(db, sql).all(...params);
      return rows.map((row) => Object.assign({}, row) as T);
    }
    const interpolated = interpolateSqlParams(sql, params);
    return runSqliteJson<T>(indexDbPath, interpolated);
  });
}

/**
 * Like querySearchSql but skips per-row cloning (node:sqlite returns fresh
 * null-prototype row objects per call). For hot internal readers that only
 * touch fields; callers must not rely on row prototypes.
 */
export async function querySearchSqlRaw<T>(
  indexDbPath: string,
  sql: string,
  params: unknown[] = []
): Promise<T[]> {
  return runSearchRead(indexDbPath, async (db) => {
    if (db) {
      return prepareCachedRead(db, sql).all(...params) as T[];
    }
    const interpolated = interpolateSqlParams(sql, params);
    return runSqliteJsonRaw<T>(indexDbPath, interpolated);
  });
}

export async function upsertSearchDocsBatch(
  indexDbPath: string,
  docs: SearchDocRowInput[]
): Promise<void> {
  if (!docs.length) {
    return;
  }
  await runSearchWrite(indexDbPath, async (db) => {
    if (db) {
      const stmt = db.prepare(`
        INSERT INTO search_docs (
          doc_type, doc_key, provider, acp_provider, item_id, title, native_title, summary,
          project_path, project_id, projects_text, branch, gtd_status, scope,
          rel_md_path, filename, linked_session_key, body, body_len, cjk_meta, cjk_body,
          last_assistant_snippet, turn_count, created_at_ms, updated_at_ms,
          archived, panel_archived, meta_sig, body_sig
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(doc_key) DO UPDATE SET
          doc_type = excluded.doc_type,
          provider = excluded.provider,
          acp_provider = excluded.acp_provider,
          item_id = excluded.item_id,
          title = excluded.title,
          native_title = excluded.native_title,
          summary = excluded.summary,
          project_path = excluded.project_path,
          project_id = excluded.project_id,
          projects_text = excluded.projects_text,
          branch = excluded.branch,
          gtd_status = excluded.gtd_status,
          scope = excluded.scope,
          rel_md_path = excluded.rel_md_path,
          filename = excluded.filename,
          linked_session_key = excluded.linked_session_key,
          body = excluded.body,
          body_len = excluded.body_len,
          cjk_meta = excluded.cjk_meta,
          cjk_body = excluded.cjk_body,
          last_assistant_snippet = excluded.last_assistant_snippet,
          turn_count = excluded.turn_count,
          created_at_ms = excluded.created_at_ms,
          updated_at_ms = excluded.updated_at_ms,
          archived = excluded.archived,
          panel_archived = excluded.panel_archived,
          meta_sig = excluded.meta_sig,
          body_sig = excluded.body_sig
      `);
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const d of docs) {
          stmt.run(
            d.docType,
            d.docKey,
            d.provider,
            d.acpProvider,
            d.itemId,
            d.title,
            d.nativeTitle ?? "",
            d.summary,
            d.projectPath,
            d.projectId,
            d.projectsText,
            d.branch,
            d.gtdStatus,
            d.scope,
            d.relMdPath,
            d.filename,
            d.linkedSessionKey,
            d.body,
            Math.max(0, Math.floor(d.bodyLen)),
            d.cjkMeta,
            d.cjkBody,
            d.lastAssistantSnippet,
            Math.max(0, Math.floor(d.turnCount)),
            Math.max(0, Math.floor(d.createdAtMs)),
            Math.max(0, Math.floor(d.updatedAtMs)),
            d.archived ? 1 : 0,
            d.panelArchived ? 1 : 0,
            d.metaSig,
            d.bodySig
          );
        }
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore rollback error
        }
        throw err;
      }
      return;
    }

    const CHUNK = 20;
    for (let i = 0; i < docs.length; i += CHUNK) {
      const slice = docs.slice(i, i + CHUNK);
      const statements = slice.map(
        (d) => `INSERT INTO search_docs (
          doc_type, doc_key, provider, acp_provider, item_id, title, native_title, summary,
          project_path, project_id, projects_text, branch, gtd_status, scope,
          rel_md_path, filename, linked_session_key, body, body_len, cjk_meta, cjk_body,
          last_assistant_snippet, turn_count, created_at_ms, updated_at_ms,
          archived, panel_archived, meta_sig, body_sig
        ) VALUES (
          ${sqlText(d.docType)}, ${sqlText(d.docKey)}, ${sqlText(d.provider)}, ${sqlText(d.acpProvider)},
          ${sqlText(d.itemId)}, ${sqlText(d.title)}, ${sqlText(d.nativeTitle ?? "")}, ${sqlText(d.summary)},
          ${sqlText(d.projectPath)}, ${sqlText(d.projectId)}, ${sqlText(d.projectsText)},
          ${sqlText(d.branch)}, ${sqlText(d.gtdStatus)}, ${sqlText(d.scope)},
          ${sqlText(d.relMdPath)}, ${sqlText(d.filename)}, ${sqlText(d.linkedSessionKey)},
          ${sqlText(d.body)}, ${Math.max(0, Math.floor(d.bodyLen))}, ${sqlText(d.cjkMeta)}, ${sqlText(d.cjkBody)},
          ${sqlText(d.lastAssistantSnippet)},
          ${Math.max(0, Math.floor(d.turnCount))}, ${Math.max(0, Math.floor(d.createdAtMs))},
          ${Math.max(0, Math.floor(d.updatedAtMs))}, ${d.archived ? 1 : 0}, ${d.panelArchived ? 1 : 0},
          ${sqlText(d.metaSig)}, ${sqlText(d.bodySig)}
        )
        ON CONFLICT(doc_key) DO UPDATE SET
          doc_type = excluded.doc_type,
          provider = excluded.provider,
          acp_provider = excluded.acp_provider,
          item_id = excluded.item_id,
          title = excluded.title,
          native_title = excluded.native_title,
          summary = excluded.summary,
          project_path = excluded.project_path,
          project_id = excluded.project_id,
          projects_text = excluded.projects_text,
          branch = excluded.branch,
          gtd_status = excluded.gtd_status,
          scope = excluded.scope,
          rel_md_path = excluded.rel_md_path,
          filename = excluded.filename,
          linked_session_key = excluded.linked_session_key,
          body = excluded.body,
          body_len = excluded.body_len,
          cjk_meta = excluded.cjk_meta,
          cjk_body = excluded.cjk_body,
          last_assistant_snippet = excluded.last_assistant_snippet,
          turn_count = excluded.turn_count,
          created_at_ms = excluded.created_at_ms,
          updated_at_ms = excluded.updated_at_ms,
          archived = excluded.archived,
          panel_archived = excluded.panel_archived,
          meta_sig = excluded.meta_sig,
          body_sig = excluded.body_sig`
      );
      await runSqliteTransaction(indexDbPath, statements);
    }
  });
}

export async function updateSearchDocsMetaBatch(
  indexDbPath: string,
  docs: SearchDocMetaUpdateInput[]
): Promise<void> {
  if (!docs.length) {
    return;
  }
  await runSearchWrite(indexDbPath, async (db) => {
    if (db) {
      const stmt = db.prepare(`
        UPDATE search_docs SET
          provider = ?,
          acp_provider = ?,
          title = ?,
          native_title = ?,
          summary = ?,
          project_path = ?,
          project_id = ?,
          projects_text = ?,
          branch = ?,
          gtd_status = ?,
          scope = ?,
          rel_md_path = ?,
          filename = ?,
          linked_session_key = ?,
          cjk_meta = ?,
          updated_at_ms = ?,
          archived = ?,
          panel_archived = ?,
          meta_sig = ?
        WHERE doc_key = ?
      `);
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const d of docs) {
          stmt.run(
            d.provider,
            d.acpProvider,
            d.title,
            d.nativeTitle ?? "",
            d.summary,
            d.projectPath,
            d.projectId,
            d.projectsText,
            d.branch,
            d.gtdStatus,
            d.scope,
            d.relMdPath,
            d.filename,
            d.linkedSessionKey,
            d.cjkMeta,
            Math.max(0, Math.floor(d.updatedAtMs)),
            d.archived ? 1 : 0,
            d.panelArchived ? 1 : 0,
            d.metaSig,
            d.docKey
          );
        }
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore
        }
        throw err;
      }
      return;
    }

    const CHUNK = 40;
    for (let i = 0; i < docs.length; i += CHUNK) {
      const slice = docs.slice(i, i + CHUNK);
      const statements = slice.map(
        (d) => `UPDATE search_docs SET
          provider = ${sqlText(d.provider)},
          acp_provider = ${sqlText(d.acpProvider)},
          title = ${sqlText(d.title)},
          native_title = ${sqlText(d.nativeTitle ?? "")},
          summary = ${sqlText(d.summary)},
          project_path = ${sqlText(d.projectPath)},
          project_id = ${sqlText(d.projectId)},
          projects_text = ${sqlText(d.projectsText)},
          branch = ${sqlText(d.branch)},
          gtd_status = ${sqlText(d.gtdStatus)},
          scope = ${sqlText(d.scope)},
          rel_md_path = ${sqlText(d.relMdPath)},
          filename = ${sqlText(d.filename)},
          linked_session_key = ${sqlText(d.linkedSessionKey)},
          cjk_meta = ${sqlText(d.cjkMeta)},
          updated_at_ms = ${Math.max(0, Math.floor(d.updatedAtMs))},
          archived = ${d.archived ? 1 : 0},
          panel_archived = ${d.panelArchived ? 1 : 0},
          meta_sig = ${sqlText(d.metaSig)}
        WHERE doc_key = ${sqlText(d.docKey)}`
      );
      await runSqliteTransaction(indexDbPath, statements);
    }
  });
}

export async function writeSearchIndexSyncMeta(
  indexDbPath: string,
  meta: { lastSyncedAtMs: number; lastCatalogMtimeMs: number; mutatedCount: number }
): Promise<void> {
  await runSearchWrite(indexDbPath, async (db) => {
    if (db) {
      let prevMutations = 0;
      try {
        const row = db
          .prepare("SELECT value FROM search_meta WHERE key = 'mutations_since_optimize'")
          .get() as { value?: string } | undefined;
        prevMutations = Number(row?.value) || 0;
      } catch {
        prevMutations = 0;
      }
      const nextMutations = prevMutations + Math.max(0, Math.floor(meta.mutatedCount));
      const shouldOptimize =
        meta.mutatedCount >= FTS_OPTIMIZE_SINGLE_BATCH_THRESHOLD ||
        nextMutations >= FTS_OPTIMIZE_MUTATION_THRESHOLD;

      db.exec("BEGIN IMMEDIATE");
      try {
        const upsert = db.prepare("INSERT OR REPLACE INTO search_meta(key, value) VALUES (?, ?)");
        upsert.run("last_synced_at_ms", String(Math.floor(meta.lastSyncedAtMs)));
        if (meta.lastCatalogMtimeMs > 0) {
          upsert.run("last_catalog_mtime_ms", String(Math.floor(meta.lastCatalogMtimeMs)));
        }
        if (shouldOptimize) {
          db.exec(
            "INSERT INTO search_docs_fts(search_docs_fts) VALUES('optimize'); INSERT INTO search_docs_cjk_fts(search_docs_cjk_fts) VALUES('optimize');"
          );
          upsert.run("mutations_since_optimize", "0");
        } else if (meta.mutatedCount > 0) {
          upsert.run("mutations_since_optimize", String(nextMutations));
        }
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore
        }
        throw err;
      }
      if (shouldOptimize) {
        try {
          db.exec("PRAGMA incremental_vacuum(200);");
        } catch {
          // ignore
        }
      }
      return;
    }

    let prevMutations = 0;
    try {
      const rows = await runSqliteReadOnlyJson<{ value?: string }>(
        indexDbPath,
        "SELECT value FROM search_meta WHERE key = 'mutations_since_optimize' LIMIT 1;"
      );
      prevMutations = Number(rows[0]?.value) || 0;
    } catch {
      prevMutations = 0;
    }
    const nextMutations = prevMutations + Math.max(0, Math.floor(meta.mutatedCount));
    const shouldOptimize =
      meta.mutatedCount >= FTS_OPTIMIZE_SINGLE_BATCH_THRESHOLD ||
      nextMutations >= FTS_OPTIMIZE_MUTATION_THRESHOLD;

    const statements = [
      `INSERT OR REPLACE INTO search_meta(key, value) VALUES ('last_synced_at_ms', ${sqlText(String(Math.floor(meta.lastSyncedAtMs)))})`
    ];
    if (meta.lastCatalogMtimeMs > 0) {
      statements.push(
        `INSERT OR REPLACE INTO search_meta(key, value) VALUES ('last_catalog_mtime_ms', ${sqlText(String(Math.floor(meta.lastCatalogMtimeMs)))})`
      );
    }
    if (shouldOptimize) {
      statements.push("INSERT INTO search_docs_fts(search_docs_fts) VALUES('optimize')");
      statements.push("INSERT INTO search_docs_cjk_fts(search_docs_cjk_fts) VALUES('optimize')");
      statements.push("INSERT OR REPLACE INTO search_meta(key, value) VALUES ('mutations_since_optimize', '0')");
    } else if (meta.mutatedCount > 0) {
      statements.push(
        `INSERT OR REPLACE INTO search_meta(key, value) VALUES ('mutations_since_optimize', ${sqlText(String(nextMutations))})`
      );
    }
    await runSqliteTransaction(indexDbPath, statements);
    if (shouldOptimize) {
      try {
        await runSqlite(indexDbPath, "PRAGMA incremental_vacuum(200);");
      } catch {
        // ignore
      }
    }
  });
}

export async function deleteSearchDocsByKeys(
  indexDbPath: string,
  docKeys: string[]
): Promise<void> {
  if (!docKeys.length) {
    return;
  }
  await runSearchWrite(indexDbPath, async (db) => {
    if (db) {
      const stmt = db.prepare("DELETE FROM search_docs WHERE doc_key = ?");
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const key of docKeys) {
          stmt.run(key);
        }
        db.exec("COMMIT");
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore
        }
        throw err;
      }
      return;
    }

    const CHUNK = 80;
    for (let i = 0; i < docKeys.length; i += CHUNK) {
      const list = docKeys
        .slice(i, i + CHUNK)
        .map(sqlText)
        .join(",");
      await runSqliteTransaction(indexDbPath, [
        `DELETE FROM search_docs WHERE doc_key IN (${list})`
      ]);
    }
  });
}

function sqlText(value: string): string {
  return `'${escapeSqlLiteral(value)}'`;
}

function interpolateSqlParams(sql: string, params: unknown[]): string {
  let index = 0;
  return sql.replace(/\?/g, () => {
    const val = params[index++];
    if (val == null) return "NULL";
    if (typeof val === "number") return Number.isFinite(val) ? String(val) : "0";
    if (typeof val === "boolean") return val ? "1" : "0";
    return `'${escapeSqlLiteral(String(val))}'`;
  });
}
