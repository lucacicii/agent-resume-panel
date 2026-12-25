import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { escapeSqlLiteral, runSqlite, runSqliteJson, runSqliteJsonRaw, runSqliteTransaction } from "../sqlite";
import type { SearchDocRowInput } from "./types";

export const SEARCH_SCHEMA_VERSION = "3";
const SQLITE_BUSY_TIMEOUT_MS = 15_000;
const READ_CONN_IDLE_MS = 5_000;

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
  cjk_bigrams TEXT NOT NULL DEFAULT '',
  last_assistant_snippet TEXT NOT NULL DEFAULT '',
  turn_count INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  source_sig TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_search_docs_type_updated ON search_docs(doc_type, updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_search_docs_type_project ON search_docs(doc_type, project_path);
CREATE INDEX IF NOT EXISTS idx_search_docs_type_project_id ON search_docs(doc_type, project_id);
CREATE INDEX IF NOT EXISTS idx_search_docs_type_gtd ON search_docs(doc_type, gtd_status);
CREATE INDEX IF NOT EXISTS idx_search_docs_type_provider ON search_docs(doc_type, provider);
CREATE INDEX IF NOT EXISTS idx_search_docs_type_archived ON search_docs(doc_type, archived);
-- Covering index for the per-sync change-detection scan; without it SQLite
-- walks the main table and reads every doc body (~50ms at 2k docs).
CREATE INDEX IF NOT EXISTS idx_search_docs_sig ON search_docs(doc_key, source_sig);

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
  cjk_bigrams,
  content='search_docs',
  content_rowid='id',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS search_docs_ai AFTER INSERT ON search_docs BEGIN
  INSERT INTO search_docs_fts(rowid, title, native_title, summary, project_path, branch, filename, body)
  VALUES (new.id, new.title, new.native_title, new.summary, new.project_path, new.branch, new.filename, new.body);
  INSERT INTO search_docs_cjk_fts(rowid, cjk_bigrams)
  VALUES (new.id, new.cjk_bigrams);
END;

CREATE TRIGGER IF NOT EXISTS search_docs_ad AFTER DELETE ON search_docs BEGIN
  INSERT INTO search_docs_fts(search_docs_fts, rowid, title, native_title, summary, project_path, branch, filename, body)
  VALUES ('delete', old.id, old.title, old.native_title, old.summary, old.project_path, old.branch, old.filename, old.body);
  INSERT INTO search_docs_cjk_fts(search_docs_cjk_fts, rowid, cjk_bigrams)
  VALUES ('delete', old.id, old.cjk_bigrams);
END;

CREATE TRIGGER IF NOT EXISTS search_docs_au AFTER UPDATE ON search_docs BEGIN
  INSERT INTO search_docs_fts(search_docs_fts, rowid, title, native_title, summary, project_path, branch, filename, body)
  VALUES ('delete', old.id, old.title, old.native_title, old.summary, old.project_path, old.branch, old.filename, old.body);
  INSERT INTO search_docs_cjk_fts(search_docs_cjk_fts, rowid, cjk_bigrams)
  VALUES ('delete', old.id, old.cjk_bigrams);
  INSERT INTO search_docs_fts(rowid, title, native_title, summary, project_path, branch, filename, body)
  VALUES (new.id, new.title, new.native_title, new.summary, new.project_path, new.branch, new.filename, new.body);
  INSERT INTO search_docs_cjk_fts(rowid, cjk_bigrams)
  VALUES (new.id, new.cjk_bigrams);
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

export async function ensureSearchIndexSchema(indexDbPath: string): Promise<void> {
  const resolved = path.resolve(indexDbPath);
  if (ensuredIndexPaths.has(resolved)) {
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

      if (existingVersion !== SEARCH_SCHEMA_VERSION) {
        closeSearchReadConnections(resolved);
        db.exec(SEARCH_INDEX_DROP_SQL);
      }

      db.exec(SEARCH_INDEX_SCHEMA_SQL);
      db.prepare("INSERT OR REPLACE INTO search_meta(key, value) VALUES (?, ?)").run(
        "schema_version",
        SEARCH_SCHEMA_VERSION
      );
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

    const prefix = existingVersion !== SEARCH_SCHEMA_VERSION ? `${SEARCH_INDEX_DROP_SQL}\n` : "";
    await runSqlite(
      resolved,
      `${prefix}${SEARCH_INDEX_SCHEMA_SQL}\nINSERT OR REPLACE INTO search_meta(key, value) VALUES ('schema_version', '${SEARCH_SCHEMA_VERSION}');`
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
          rel_md_path, filename, linked_session_key, body, cjk_bigrams,
          last_assistant_snippet, turn_count, created_at_ms, updated_at_ms, archived, source_sig
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          cjk_bigrams = excluded.cjk_bigrams,
          last_assistant_snippet = excluded.last_assistant_snippet,
          turn_count = excluded.turn_count,
          created_at_ms = excluded.created_at_ms,
          updated_at_ms = excluded.updated_at_ms,
          archived = excluded.archived,
          source_sig = excluded.source_sig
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
            d.cjkBigrams,
            d.lastAssistantSnippet,
            Math.max(0, Math.floor(d.turnCount)),
            Math.max(0, Math.floor(d.createdAtMs)),
            Math.max(0, Math.floor(d.updatedAtMs)),
            d.archived ? 1 : 0,
            d.sourceSig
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
          rel_md_path, filename, linked_session_key, body, cjk_bigrams,
          last_assistant_snippet, turn_count, created_at_ms, updated_at_ms, archived, source_sig
        ) VALUES (
          ${sqlText(d.docType)}, ${sqlText(d.docKey)}, ${sqlText(d.provider)}, ${sqlText(d.acpProvider)},
          ${sqlText(d.itemId)}, ${sqlText(d.title)}, ${sqlText(d.nativeTitle ?? "")}, ${sqlText(d.summary)},
          ${sqlText(d.projectPath)}, ${sqlText(d.projectId)}, ${sqlText(d.projectsText)},
          ${sqlText(d.branch)}, ${sqlText(d.gtdStatus)}, ${sqlText(d.scope)},
          ${sqlText(d.relMdPath)}, ${sqlText(d.filename)}, ${sqlText(d.linkedSessionKey)},
          ${sqlText(d.body)}, ${sqlText(d.cjkBigrams)}, ${sqlText(d.lastAssistantSnippet)},
          ${Math.max(0, Math.floor(d.turnCount))}, ${Math.max(0, Math.floor(d.createdAtMs))},
          ${Math.max(0, Math.floor(d.updatedAtMs))}, ${d.archived ? 1 : 0}, ${sqlText(d.sourceSig)}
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
          cjk_bigrams = excluded.cjk_bigrams,
          last_assistant_snippet = excluded.last_assistant_snippet,
          turn_count = excluded.turn_count,
          created_at_ms = excluded.created_at_ms,
          updated_at_ms = excluded.updated_at_ms,
          archived = excluded.archived,
          source_sig = excluded.source_sig`
      );
      await runSqliteTransaction(indexDbPath, statements);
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
