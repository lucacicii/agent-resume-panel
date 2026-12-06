import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const {
  extractJsonlTurnArtifacts,
  extractJsonlFilesTurns,
  turnsToBodyText,
  extractLastAssistantSnippet,
  getCachedJsonlTurnCount,
  extractJsonlTurnWindow
} = await import("../dist/search/extract.js");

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
