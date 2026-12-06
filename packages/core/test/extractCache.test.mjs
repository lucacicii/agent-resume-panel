import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const {
  extractJsonlTurnArtifacts,
  extractJsonlFilesTurns,
  turnsToBodyText,
  extractLastAssistantSnippet,
  getCachedJsonlTurnCount,
  extractJsonlTurnWindow
} = await import("../dist/search/extract.js");
const {
  closeSqliteConnections,
  runSqlite,
  runSqliteJson
} = await import("../dist/sqlite.js");

async function makeTmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "arp-extract-"));
}

function claudeLine(type, text, timestamp) {
  return JSON.stringify({ type, message: { content: text }, timestamp });
}

test("extractJsonlTurnArtifacts matches full turn extraction on a fresh file", async () => {
  const dir = await makeTmpDir();
  const file = path.join(dir, "s.jsonl");
  const lines = [
    claudeLine("user", "first question", "2026-01-01T00:00:01Z"),
    claudeLine("assistant", "first answer", "2026-01-01T00:00:02Z"),
    claudeLine("user", "second question", "2026-01-01T00:00:03Z")
  ];
  await fs.writeFile(file, lines.join("\n") + "\n", "utf8");

  const artifacts = await extractJsonlTurnArtifacts([file], "claude", 100_000);
  const turns = await extractJsonlFilesTurns([file], "claude");
  assert.equal(artifacts.turnCount, turns.length);
  assert.equal(artifacts.body, turnsToBodyText(turns, 100_000));
  assert.equal(artifacts.lastAssistantSnippet, extractLastAssistantSnippet(turns));
  assert.ok(artifacts.createdAtMs > 0);
  await fs.rm(dir, { recursive: true, force: true });
});

test("appending lines updates artifacts incrementally and matches a full re-parse", async () => {
  const dir = await makeTmpDir();
  const file = path.join(dir, "s.jsonl");
  await fs.writeFile(file, claudeLine("user", "q1", "2026-01-01T00:00:01Z") + "\n", "utf8");
  await extractJsonlTurnArtifacts([file], "claude", 100_000);

  await fs.appendFile(
    file,
    [claudeLine("assistant", "a1", "2026-01-01T00:00:02Z"), claudeLine("user", "q2", "2026-01-01T00:00:03Z")].join("\n") + "\n",
    "utf8"
  );
  const incremental = await extractJsonlTurnArtifacts([file], "claude", 100_000);
  const turns = await extractJsonlFilesTurns([file], "claude");
  assert.equal(incremental.turnCount, 3);
  assert.equal(incremental.turnCount, turns.length);
  assert.equal(incremental.body, turnsToBodyText(turns, 100_000));
  assert.equal(incremental.lastAssistantSnippet, extractLastAssistantSnippet(turns));
  await fs.rm(dir, { recursive: true, force: true });
});

test("a trailing partial line is carried until its newline arrives", async () => {
  const dir = await makeTmpDir();
  const file = path.join(dir, "s.jsonl");
  await fs.writeFile(file, claudeLine("user", "q1", "2026-01-01T00:00:01Z") + "\n", "utf8");
  const first = await extractJsonlTurnArtifacts([file], "claude", 100_000);
  assert.equal(first.turnCount, 1);

  const fullLine = claudeLine("assistant", "partial answer", "2026-01-01T00:00:02Z");
  await fs.appendFile(file, fullLine.slice(0, 20), "utf8");
  const mid = await extractJsonlTurnArtifacts([file], "claude", 100_000);
  assert.equal(mid.turnCount, 1);

  await fs.appendFile(file, fullLine.slice(20) + "\n", "utf8");
  const done = await extractJsonlTurnArtifacts([file], "claude", 100_000);
  assert.equal(done.turnCount, 2);
  assert.ok(done.lastAssistantSnippet.length > 0);
  await fs.rm(dir, { recursive: true, force: true });
});

test("in-place edits of the same size rebuild artifacts from scratch", async () => {
  const dir = await makeTmpDir();
  const file = path.join(dir, "s.jsonl");
  const lineA = claudeLine("user", "original question", "2026-01-01T00:00:01Z");
  await fs.writeFile(file, lineA + "\n", "utf8");
  await extractJsonlTurnArtifacts([file], "claude", 100_000);

  // Shorter in-place rewrite: same mtime path is irrelevant; a non-growing size
  // must trigger a full rebuild, not an incremental append.
  const lineB = claudeLine("user", "edited question", "2026-01-01T00:00:01Z");
  await fs.writeFile(file, lineB + "\n", "utf8");
  const rebuilt = await extractJsonlTurnArtifacts([file], "claude", 100_000);
  const turns = await extractJsonlFilesTurns([file], "claude");
  assert.equal(rebuilt.body, turnsToBodyText(turns, 100_000));
  assert.ok(rebuilt.body.includes("edited"));
  await fs.rm(dir, { recursive: true, force: true });
});

test("a file without a trailing newline indexes its final line", async () => {
  const dir = await makeTmpDir();
  const file = path.join(dir, "s.jsonl");
  await fs.writeFile(
    file,
    [claudeLine("user", "q1", "2026-01-01T00:00:01Z"), claudeLine("assistant", "final answer", "2026-01-01T00:00:02Z")].join("\n"),
    "utf8"
  );
  const artifacts = await extractJsonlTurnArtifacts([file], "claude", 100_000);
  assert.equal(artifacts.turnCount, 2);
  assert.equal(artifacts.lastAssistantSnippet, "final answer");
  await fs.rm(dir, { recursive: true, force: true });
});

test("a rewrite that grows the file is not misread as an append", async () => {
  const dir = await makeTmpDir();
  const file = path.join(dir, "s.jsonl");
  await fs.writeFile(file, claudeLine("user", "original question", "2026-01-01T00:00:01Z") + "\n", "utf8");
  await extractJsonlTurnArtifacts([file], "claude", 100_000);

  const rewritten = [
    claudeLine("user", "completely new question", "2026-01-02T00:00:01Z"),
    claudeLine("assistant", "completely new answer", "2026-01-02T00:00:02Z")
  ].join("\n") + "\n";
  await fs.writeFile(file, rewritten, "utf8");
  const rebuilt = await extractJsonlTurnArtifacts([file], "claude", 100_000);
  const turns = await extractJsonlFilesTurns([file], "claude");
  assert.equal(rebuilt.turnCount, 2);
  assert.equal(rebuilt.body, turnsToBodyText(turns, 100_000));
  assert.ok(!rebuilt.body.includes("original"));
  await fs.rm(dir, { recursive: true, force: true });
});

test("multi-file refs fall back to uncached full extraction", async () => {
  const dir = await makeTmpDir();
  const a = path.join(dir, "a.jsonl");
  const b = path.join(dir, "b.jsonl");
  await fs.writeFile(a, claudeLine("user", "from a", "2026-01-01T00:00:01Z") + "\n", "utf8");
  await fs.writeFile(b, claudeLine("assistant", "from b", "2026-01-01T00:00:02Z") + "\n", "utf8");
  const artifacts = await extractJsonlTurnArtifacts([a, b], "claude", 100_000);
  const turns = await extractJsonlFilesTurns([a, b], "claude");
  assert.equal(artifacts.turnCount, turns.length);
  assert.equal(artifacts.body, turnsToBodyText(turns, 100_000));
  await fs.rm(dir, { recursive: true, force: true });
});

test("turn window head/tail/range match a full parse slice exactly", async () => {
  const dir = await makeTmpDir();
  const file = path.join(dir, "s.jsonl");
  const lines = [];
  for (let i = 0; i < 30; i++) {
    lines.push(claudeLine(i % 2 === 0 ? "user" : "assistant", `turn body ${i + 1}`, `2026-01-01T00:${String(i).padStart(2, "0")}:00Z`));
    // Non-turn line must not inflate the count or window indices.
    if (i % 5 === 0) lines.push(JSON.stringify({ type: "system", note: `skip ${i}` }));
  }
  await fs.writeFile(file, lines.join("\n") + "\n", "utf8");

  // Populate the incremental cache so getCachedJsonlTurnCount hits (same maxBodyChars).
  await extractJsonlTurnArtifacts([file], "claude", 100_000);
  const all = await extractJsonlFilesTurns([file], "claude");
  const total = await getCachedJsonlTurnCount(file, "claude", 100_000);
  assert.equal(total, all.length);

  const head = await extractJsonlTurnWindow(file, "claude", { head: 5 });
  assert.deepEqual(
    head.map((t) => [t.index, t.text]),
    all.slice(0, 5).map((t) => [t.index, t.text])
  );

  const tail = await extractJsonlTurnWindow(file, "claude", { tail: 4, totalTurns: total });
  assert.deepEqual(
    tail.map((t) => [t.index, t.text]),
    all.slice(all.length - 4).map((t) => [t.index, t.text])
  );

  const range = await extractJsonlTurnWindow(file, "claude", { rangeFrom: 6, rangeTo: 9 });
  assert.deepEqual(
    range.map((t) => [t.index, t.text]),
    all.slice(5, 9).map((t) => [t.index, t.text])
  );
  await fs.rm(dir, { recursive: true, force: true });
});

test("turn window falls back beyond the prefetched chunk and across chunk boundaries", async () => {
  const dir = await makeTmpDir();
  const file = path.join(dir, "big.jsonl");
  // >4MB file: head window lives inside the first chunk, range extends past it.
  const parts = [];
  for (let i = 0; i < 4000; i++) {
    parts.push(claudeLine(i % 2 === 0 ? "user" : "assistant", `turn ${i + 1} ` + "x".repeat(1200), `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}Z`));
  }
  await fs.writeFile(file, parts.join("\n") + "\n", "utf8");
  assert.ok((await fs.stat(file)).size > 4 * 1024 * 1024);

  await extractJsonlTurnArtifacts([file], "claude", 512_000);
  const total = await getCachedJsonlTurnCount(file, "claude");
  const all = await extractJsonlFilesTurns([file], "claude");
  assert.equal(total, all.length);

  const head = await extractJsonlTurnWindow(file, "claude", { head: 3 });
  assert.deepEqual(
    head.map((t) => [t.index, t.text]),
    all.slice(0, 3).map((t) => [t.index, t.text])
  );

  const range = await extractJsonlTurnWindow(file, "claude", { rangeFrom: all.length - 1, rangeTo: all.length });
  assert.deepEqual(
    range.map((t) => [t.index, t.text]),
    all.slice(all.length - 2).map((t) => [t.index, t.text])
  );

  const tail = await extractJsonlTurnWindow(file, "claude", { tail: 3, totalTurns: total });
  assert.deepEqual(
    tail.map((t) => [t.index, t.text]),
    all.slice(all.length - 3).map((t) => [t.index, t.text])
  );
  await fs.rm(dir, { recursive: true, force: true });
});

test("getCachedJsonlTurnCount returns undefined before the cache is populated", async () => {
  const dir = await makeTmpDir();
  const file = path.join(dir, "fresh.jsonl");
  await fs.writeFile(file, claudeLine("user", "only turn", "2026-01-01T00:00:01Z") + "\n", "utf8");
  assert.equal(await getCachedJsonlTurnCount(file, "claude"), undefined);
  await fs.rm(dir, { recursive: true, force: true });
});

test("persistent sqlite connection detects in-place backup restore (same inode) without losing rows", async () => {
  const dir = await makeTmpDir();
  const liveDb = path.join(dir, "catalog.db");
  const backupDb = path.join(dir, "backup.db");
  try {
    // Seed liveDb with old rows using the persistent connection cache.
    await runSqlite(liveDb, "CREATE TABLE items (id TEXT PRIMARY KEY); INSERT INTO items(id) VALUES ('old1'), ('old2');");
    const before = await runSqliteJson(liveDb, "SELECT id FROM items ORDER BY id;");
    assert.deepEqual(before.map((r) => r.id), ["old1", "old2"]);

    // Prepare a separate backup DB (checkpointed single file) with a restored row.
    await runSqlite(backupDb, "CREATE TABLE items (id TEXT PRIMARY KEY); INSERT INTO items(id) VALUES ('restored');");
    await runSqlite(backupDb, "PRAGMA wal_checkpoint(TRUNCATE);");
    closeSqliteConnections(backupDb);

    // Overwrite liveDb IN PLACE (preserving liveDb's inode, just like `cp backup.db catalog.db`).
    const backupBytes = await fs.readFile(backupDb);
    const liveInoBefore = (await fs.stat(liveDb)).ino;
    // Remove sidecar WAL/SHM files just like a manual restore over a checkpointed backup.
    await fs.rm(`${liveDb}-wal`, { force: true });
    await fs.rm(`${liveDb}-shm`, { force: true });
    await fs.writeFile(liveDb, backupBytes);
    const liveInoAfter = (await fs.stat(liveDb)).ino;
    assert.equal(liveInoAfter, liveInoBefore, "in-place write keeps the same inode");

    // Subsequent read must see the restored data, not stale page cache from the old handle.
    const afterRestore = await runSqliteJson(liveDb, "SELECT id FROM items ORDER BY id;");
    assert.deepEqual(afterRestore.map((r) => r.id), ["restored"]);

    // Subsequent write must preserve restored rows rather than clobbering them.
    await runSqlite(liveDb, "INSERT INTO items(id) VALUES ('after-restore');");
    closeSqliteConnections(liveDb);
    const freshRead = await runSqliteJson(liveDb, "SELECT id FROM items ORDER BY id;");
    assert.deepEqual(freshRead.map((r) => r.id), ["after-restore", "restored"]);
  } finally {
    closeSqliteConnections(liveDb);
    closeSqliteConnections(backupDb);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("incremental JSONL cache copies carry/boundary out of large read buffers (no ArrayBuffer pinning)", async () => {
  const dir = await makeTmpDir();
  try {
    const extractUrl = new URL("../dist/search/extract.js", import.meta.url).href;
    // Create 3 x ~6MB JSONL files (18MB total) with trailing partial lines.
    const files = [];
    for (let f = 0; f < 3; f++) {
      const filePath = path.join(dir, `big-${f}.jsonl`);
      const pad = "x".repeat(4000);
      const chunks = [];
      for (let i = 0; i < 1500; i++) {
        chunks.push(claudeLine(i % 2 === 0 ? "user" : "assistant", `f${f}-${i}-${pad}`, "2026-01-01T00:00:00Z"));
      }
      // Leave an incomplete trailing line so `carry` is non-empty too.
      await fs.writeFile(filePath, chunks.join("\n") + '\n{"type":"user","partial":', "utf8");
      files.push(filePath);
    }

    const probe = `
      const { extractJsonlTurnArtifacts } = await import(${JSON.stringify(extractUrl)});
      const files = ${JSON.stringify(files)};
      for (const f of files) {
        await extractJsonlTurnArtifacts([f], "claude", 4096);
      }
      global.gc();
      global.gc();
      console.log(JSON.stringify({ arrayBuffers: process.memoryUsage().arrayBuffers }));
    `;
    const out = execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", probe], {
      encoding: "utf8"
    });
    const { arrayBuffers } = JSON.parse(out.trim().split("\n").pop());
    // Without copying carry/boundary out of the read Buffer, arrayBuffers would stay >= 18MB.
    assert.ok(
      arrayBuffers < 4 * 1024 * 1024,
      `expected detached small carry/boundary buffers (<4MB), got ${(arrayBuffers / 1024 / 1024).toFixed(2)}MB`
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("persistent sqlite connection preserves concurrent multi-process WAL writes after checkpoint", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const dir = await makeTmpDir();
  const dbPath = path.join(dir, "catalog.db");
  try {
    // Process A opens persistent RW handle via sqlite.ts
    await runSqlite(dbPath, "CREATE TABLE items (id TEXT PRIMARY KEY); INSERT INTO items VALUES ('a1');");

    // Process B writes, checkpoints onto the same inode, then commits another tx to -wal
    const dbB = new DatabaseSync(dbPath);
    dbB.exec("PRAGMA journal_mode = WAL;");
    dbB.exec("INSERT INTO items VALUES ('b_checkpointed');");
    dbB.exec("PRAGMA wal_checkpoint(PASSIVE);");
    dbB.exec("INSERT INTO items VALUES ('b_in_wal');");
    dbB.close();

    // Process A queries within the idle window: must preserve b_in_wal and never clobber -wal
    const rows = await runSqliteJson(dbPath, "SELECT id FROM items ORDER BY id;");
    assert.deepEqual(rows.map((r) => r.id), ["a1", "b_checkpointed", "b_in_wal"]);
  } finally {
    closeSqliteConnections(dbPath);
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("partial-line append keeps boundary guard intact so subsequent grown rewrite is detected", async () => {
  const dir = await makeTmpDir();
  const file = path.join(dir, "partial-rewrite.jsonl");
  try {
    const initial = [
      claudeLine("user", "original turn one", "2026-01-01T00:00:01Z"),
      claudeLine("assistant", "original reply one", "2026-01-01T00:00:02Z")
    ].join("\n") + "\n";
    await fs.writeFile(file, initial, "utf8");
    const first = await extractJsonlTurnArtifacts([file], "claude", 512_000);
    assert.equal(first.turnCount, 2);

    // Append an incomplete partial line (consumed === 0): must NOT wipe cached boundary.
    await fs.appendFile(file, '{"type":"user","partial":', "utf8");
    const afterPartial = await extractJsonlTurnArtifacts([file], "claude", 512_000);
    assert.equal(afterPartial.turnCount, 2);

    // Rewrite the whole file so it grows beyond the previous size with completely new content.
    const rewritten = [
      claudeLine("user", "brand new rewritten question alpha", "2026-01-02T00:00:01Z"),
      claudeLine("assistant", "brand new rewritten answer beta", "2026-01-02T00:00:02Z"),
      claudeLine("user", "brand new third turn gamma", "2026-01-02T00:00:03Z")
    ].join("\n") + "\n";
    assert.ok(rewritten.length > (await fs.stat(file)).size);
    await fs.writeFile(file, rewritten, "utf8");

    const afterRewrite = await extractJsonlTurnArtifacts([file], "claude", 512_000);
    assert.equal(afterRewrite.turnCount, 3);
    assert.ok(!afterRewrite.body.includes("original turn one"), "stale pre-rewrite body must not leak");
    assert.ok(afterRewrite.body.includes("brand new rewritten question alpha"));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
