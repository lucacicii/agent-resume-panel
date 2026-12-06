import { spawn } from "node:child_process";
import * as fsSync from "node:fs";
import * as path from "node:path";

/** Wait for locks (ms) when VS Code extension / other processes hold catalog.db */
const SQLITE_BUSY_TIMEOUT_MS = 15_000;
const SQLITE_MAX_ATTEMPTS = 10;
/** Hard cap on a single sqlite3 invocation so a wedged child can never hang an IPC forever. */
const SQLITE_EXEC_TIMEOUT_MS = 60_000;

export function escapeSqlLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("database is locked") ||
    message.includes("SQLITE_BUSY") ||
    message.includes("database is locked (5)") ||
    message.includes("cannot start a transaction within a transaction") ||
    (message.includes("table ") && message.includes(" is locked"))
  );
}

// In-process SQLite engine (Node 22+)
type NodeDatabaseSyncType = {
  new (
    location: string,
    options?: { readOnly?: boolean; open?: boolean; enableForeignKeyConstraints?: boolean }
  ): {
    exec(sql: string): void;
    prepare(sql: string): {
      all(...params: unknown[]): unknown[];
      run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    };
    close(): void;
  };
};
type NodeDatabase = InstanceType<NodeDatabaseSyncType>;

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

const dbQueues = new Map<string, Promise<void>>();

/**
 * Persistent connections. Opening a DatabaseSync re-reads sqlite_master (schema parse)
 * and re-runs PRAGMAs, which costs ~0.1-1ms per call; sync flows issue hundreds of
 * statements per second, so connections stay open and are validated by
 * (ino, dev, mtimeNs, ctimeNs, size). A failed stat (file deleted), changed inode
 * (file replaced), or changed mtime/ctime/size (in-place backup restore via cp)
 * drops the cache; any operation error also drops the connection so a half-open
 * transaction can never poison later statements.
 */
const CONN_IDLE_CLOSE_MS = 1_500;

interface FileIdentity {
  ino: bigint;
  dev: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
}
interface CachedConnection extends FileIdentity {
  db: NodeDatabase;
  walIdentity?: FileIdentity;
  timer?: ReturnType<typeof setTimeout>;
}
const rwConnections = new Map<string, CachedConnection>();
const roConnections = new Map<string, CachedConnection>();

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

function scheduleConnectionIdleClose(
  map: Map<string, CachedConnection>,
  resolved: string,
  entry: CachedConnection
): void {
  if (entry.timer) {
    clearTimeout(entry.timer);
  }
  entry.timer = setTimeout(() => {
    if (map.get(resolved) === entry) {
      dropConnection(map, resolved);
    }
  }, CONN_IDLE_CLOSE_MS);
  entry.timer.unref?.();
}

function refreshCachedIdentity(map: Map<string, CachedConnection>, resolved: string, db: NodeDatabase): void {
  const cached = map.get(resolved);
  if (!cached || cached.db !== db) return;
  const next = statFileIdentity(resolved);
  if (next && next.ino === cached.ino && next.dev === cached.dev) {
    cached.mtimeNs = next.mtimeNs;
    cached.ctimeNs = next.ctimeNs;
    cached.size = next.size;
  }
  const walSt = statFileIdentity(`${resolved}-wal`);
  if (walSt) {
    cached.walIdentity = walSt;
  }
  scheduleConnectionIdleClose(map, resolved, cached);
}

function dropConnection(map: Map<string, CachedConnection>, resolved: string): void {
  const cached = map.get(resolved);
  if (!cached) return;
  if (cached.timer) {
    clearTimeout(cached.timer);
    cached.timer = undefined;
  }
  map.delete(resolved);
  try {
    cached.db.close();
  } catch {
    // ignore close errors on already-broken connections
  }
}

/**
 * Safely retire a cached RW handle after an external in-place overwrite of the
 * same inode whose WAL sidecar was externally removed (e.g. `rm -wal -shm && cp backup.db catalog.db`).
 * Only called when `-wal` is confirmed absent on disk, so multi-process WAL
 * checkpoints (where `-wal` remains intact) never trigger file snapshots or deletion.
 */
function dropStaleReplacedConnection(
  map: Map<string, CachedConnection>,
  resolved: string,
  readonly: boolean,
  currentSt: FileIdentity | undefined,
  currentWalSt: FileIdentity | undefined
): void {
  const cached = map.get(resolved);
  if (!cached) return;
  const inPlaceRestoreAfterWalRemoval =
    !readonly &&
    Boolean(currentSt) &&
    cached.ino === currentSt!.ino &&
    cached.dev === currentSt!.dev &&
    cached.walIdentity !== undefined &&
    currentWalSt === undefined;
  if (!inPlaceRestoreAfterWalRemoval) {
    dropConnection(map, resolved);
    return;
  }
  let snapshot: Buffer | undefined;
  try {
    snapshot = fsSync.readFileSync(resolved);
  } catch {
    snapshot = undefined;
  }
  dropConnection(map, resolved);
  if (!snapshot) return;
  const afterClose = statFileIdentity(resolved);
  if (!afterClose || !sameFileIdentity(currentSt!, afterClose)) {
    try {
      fsSync.writeFileSync(resolved, snapshot);
      fsSync.rmSync(`${resolved}-wal`, { force: true });
      fsSync.rmSync(`${resolved}-shm`, { force: true });
    } catch {
      // best effort
    }
  }
}

function openNewConnection(resolved: string, readonly: boolean): NodeDatabase | null {
  let db: NodeDatabase | null = null;
  try {
    db = readonly
      ? new NodeDatabaseSync!(resolved, { readOnly: true })
      : new NodeDatabaseSync!(resolved);
    db.exec(readonly
      ? `PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}; PRAGMA query_only = ON;`
      : `PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -8000;`);
    return db;
  } catch {
    try {
      db?.close();
    } catch {
      // ignore close error
    }
    return null;
  }
}

function acquireConnection(resolved: string, readonly: boolean): NodeDatabase | null {
  if (!NodeDatabaseSync) return null;
  const map = readonly ? roConnections : rwConnections;
  const st = statFileIdentity(resolved);
  if (!st) {
    // File missing: drop any cached handle pointing at the old inode. A writable
    // open recreates the file below (matches the previous per-call behavior).
    dropConnection(map, resolved);
  }

  const cached = map.get(resolved);
  if (cached && st && sameFileIdentity(cached, st)) {
    scheduleConnectionIdleClose(map, resolved, cached);
    return cached.db;
  }
  if (cached) {
    const currentWalSt = !readonly ? statFileIdentity(`${resolved}-wal`) : undefined;
    const sameInode = Boolean(st) && cached.ino === st!.ino && cached.dev === st!.dev;
    const walStillIntact =
      !readonly &&
      sameInode &&
      currentWalSt !== undefined &&
      (cached.walIdentity === undefined ||
        (currentWalSt.ino === cached.walIdentity.ino && currentWalSt.dev === cached.walIdentity.dev));
    if (walStillIntact && st) {
      // Another SQLite process checkpointed WAL frames onto the same inode; SQLite
      // observes those changes natively via -shm without dropping or overwriting anything.
      cached.mtimeNs = st.mtimeNs;
      cached.ctimeNs = st.ctimeNs;
      cached.size = st.size;
      cached.walIdentity = currentWalSt;
      scheduleConnectionIdleClose(map, resolved, cached);
      return cached.db;
    }
    dropStaleReplacedConnection(map, resolved, readonly, st, currentWalSt);
  }

  const db = openNewConnection(resolved, readonly);
  if (!db) return null;
  const identity = statFileIdentity(resolved) ?? st;
  if (identity) {
    const walIdentity = !readonly ? statFileIdentity(`${resolved}-wal`) : undefined;
    const entry: CachedConnection = { db, ...identity, walIdentity };
    scheduleConnectionIdleClose(map, resolved, entry);
    map.set(resolved, entry);
  }
  return db;
}

/** Test/diagnostic hook: close all cached connections (e.g. around db file swaps). */
export function closeSqliteConnections(dbPath?: string): void {
  if (dbPath) {
    const resolved = path.resolve(dbPath);
    dropConnection(rwConnections, resolved);
    dropConnection(roConnections, resolved);
    return;
  }
  for (const resolved of [...rwConnections.keys()]) dropConnection(rwConnections, resolved);
  for (const resolved of [...roConnections.keys()]) dropConnection(roConnections, resolved);
}

function withInProcessDb<T>(
  dbPath: string,
  readonly: boolean,
  operation: (db: NodeDatabase) => T
): Promise<T | undefined> {
  if (!NodeDatabaseSync) return Promise.resolve(undefined);
  const resolved = path.resolve(dbPath);
  const key = `${readonly ? "ro" : "rw"}:${resolved}`;
  const previous = dbQueues.get(key) || Promise.resolve();
  const task = previous.then(() => {
    const db = acquireConnection(resolved, readonly);
    if (!db) return undefined;
    try {
      const value = operation(db);
      if (!readonly) {
        // Keep cached stat metadata aligned after our own writes/checkpoints so
        // self-checkpoints don't trigger redundant reopens while external in-place
        // restores still invalidate the handle immediately.
        refreshCachedIdentity(rwConnections, resolved, db);
      }
      return value;
    } catch (error) {
      // Discard the connection: an aborted transaction or broken state must not
      // leak into later operations (replaced the old open/close-per-call cleanup).
      dropConnection(readonly ? roConnections : rwConnections, resolved);
      throw error;
    }
  });
  dbQueues.set(key, task.then(() => undefined, () => undefined));
  return task;
}

function toPlainRows<T>(rows: unknown[]): T[] {
  return rows.map((row) => Object.assign({}, row) as T);
}

function executeSqlOnDb(db: NodeDatabase, sql: string): void {
  db.exec(sql);
}

/**
 * Split a multi-statement SQL string on statement boundaries, ignoring semicolons
 * inside string literals, quoted identifiers, and SQL comments. The naive split corrupted statements whose values
 * contained semicolons (session titles, search terms).
 */
function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: string | null = null;
  let lineComment = false;
  let blockComment = false;
  const len = sql.length;
  for (let i = 0; i < len; i++) {
    const ch = sql[i];
    if (lineComment) {
      current += ch;
      if (ch === "\n") lineComment = false;
      continue;
    }
    if (blockComment) {
      current += ch;
      if (ch === "*" && sql[i + 1] === "/") {
        current += sql[++i];
        blockComment = false;
      }
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) {
          current += sql[++i];
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      lineComment = true;
      current += ch;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      blockComment = true;
      current += ch + sql[++i];
      continue;
    }
    if (ch === ";") {
      out.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  out.push(current);
  return out.map((s) => s.trim()).filter(Boolean);
}

function querySqlOnDb<T>(db: NodeDatabase, sql: string, raw = false): T[] {
  const statements = splitSqlStatements(sql);
  if (statements.length === 0) return [];
  if (statements.length === 1) {
    const rows = db.prepare(statements[0]).all();
    return raw ? (rows as T[]) : toPlainRows<T>(rows);
  }

  let selectIndex = -1;
  for (let i = statements.length - 1; i >= 0; i--) {
    const upper = statements[i].toUpperCase();
    if (upper.startsWith("SELECT") || upper.startsWith("PRAGMA") || upper.startsWith("WITH")) {
      selectIndex = i;
      break;
    }
  }
  if (selectIndex < 0) {
    db.exec(sql);
    return [];
  }
  if (selectIndex > 0) db.exec(`${statements.slice(0, selectIndex).join(";\n")};`);
  const rows = db.prepare(statements[selectIndex]).all();
  const result = raw ? (rows as T[]) : toPlainRows<T>(rows);
  if (selectIndex < statements.length - 1) db.exec(`${statements.slice(selectIndex + 1).join(";\n")};`);
  return result;
}

function runSqlite3Once(
  dbPath: string,
  sql: string,
  options?: { json?: boolean; maxBuffer?: number; readonly?: boolean }
): Promise<string> {
  const args: string[] = [];
  if (options?.readonly) {
    args.push("-readonly");
  }
  if (options?.json) {
    args.push("-json");
  }
  // SQL via stdin avoids ARG_MAX limits when inserting long Ask replies / digests.
  args.push("-cmd", `.timeout ${SQLITE_BUSY_TIMEOUT_MS}`, dbPath);
  const maxBuffer = options?.maxBuffer ?? (options?.json ? 20 * 1024 * 1024 : 1024 * 1024);

  return new Promise((resolve, reject) => {
    const child = spawn("sqlite3", args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    // A child that never exits (e.g. stuck on a lock or a wedged FS) would leave
    // the enclosing IPC promise pending forever; kill it so the caller can recover.
    const killTimer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(stderr.trim() || `sqlite3 timed out after ${SQLITE_EXEC_TIMEOUT_MS / 1000}s.`));
    }, SQLITE_EXEC_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
      if (stdout.length > maxBuffer) {
        clearTimeout(killTimer);
        child.kill();
        reject(new Error("sqlite3 stdout exceeded maxBuffer."));
      }
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(killTimer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(killTimer);
      if (code === 0) {
        resolve(stdout);
        return;
      }
      reject(new Error(stderr.trim() || `sqlite3 exited with code ${code ?? "unknown"}.`));
    });
    child.stdin.on("error", (error) => {
      clearTimeout(killTimer);
      reject(error);
    });
    child.stdin.end(sql);
  });
}

/**
 * Execute SQL with in-process SQLite or fallback to sqlite3 CLI with retry.
 */
async function execSqlite3(
  dbPath: string,
  sql: string,
  options?: { json?: boolean; maxBuffer?: number; readonly?: boolean }
): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= SQLITE_MAX_ATTEMPTS; attempt++) {
    try {
      const stdout = await runSqlite3Once(dbPath, sql, options);
      return stdout || "";
    } catch (error) {
      lastError = error;
      if (!isBusyError(error) || attempt === SQLITE_MAX_ATTEMPTS) {
        throw error;
      }
      // exponential-ish backoff: 40, 160, 360, … ms
      await sleep(40 * attempt * attempt);
    }
  }
  throw lastError;
}

export async function runSqlite(dbPath: string, sql: string): Promise<void> {
  const result = await withInProcessDb(dbPath, false, (db) => {
    executeSqlOnDb(db, sql);
    return true;
  });
  if (result === true) return;
  await execSqlite3(dbPath, sql);
}

export async function runSqliteJson<T>(dbPath: string, sql: string): Promise<T[]> {
  const result = await withInProcessDb(dbPath, false, (db) => querySqlOnDb<T>(db, sql));
  if (result !== undefined) return result;
  const stdout = await execSqlite3(dbPath, sql, { json: true, maxBuffer: 20 * 1024 * 1024 });
  return JSON.parse(stdout || "[]") as T[];
}

/**
 * Like runSqliteJson but skips per-row cloning (node:sqlite returns fresh
 * null-prototype row objects per call). For hot internal readers that only
 * touch fields; callers must not rely on row prototypes.
 */
export async function runSqliteJsonRaw<T>(dbPath: string, sql: string): Promise<T[]> {
  const result = await withInProcessDb(dbPath, false, (db) => querySqlOnDb<T>(db, sql, true));
  if (result !== undefined) return result;
  const stdout = await execSqlite3(dbPath, sql, { json: true, maxBuffer: 20 * 1024 * 1024 });
  return JSON.parse(stdout || "[]") as T[];
}

/** Read external SQLite databases without allowing SQLite to create or update files. */
export async function runSqliteReadOnlyJson<T>(dbPath: string, sql: string): Promise<T[]> {
  const result = await withInProcessDb(dbPath, true, (db) => querySqlOnDb<T>(db, sql));
  if (result !== undefined) return result;
  const stdout = await execSqlite3(dbPath, sql, {
    json: true,
    maxBuffer: 20 * 1024 * 1024,
    readonly: true
  });
  return JSON.parse(stdout || "[]") as T[];
}

/** Run multiple statements in one connection under BEGIN IMMEDIATE (reduces lock races). */
export async function runSqliteTransaction(dbPath: string, statements: string[]): Promise<void> {
  const body = statements.map((s) => s.replace(/;\s*$/, "")).join(";\n");
  const sql = `BEGIN IMMEDIATE;\n${body};\nCOMMIT;`;
  await runSqlite(dbPath, sql);
}
