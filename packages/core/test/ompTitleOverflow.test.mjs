import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  OMP_TITLE_SLOT_BYTES,
  catalogDbPath,
  normalizeOmpTitleSlotContent,
  providerRegistry,
  repairAndNormalizeOmpSessionFile,
  repairOmpTitleOverflowContent,
  resolvePluginSettings,
  runSqliteJson,
  serializeOmpTitleSlot,
  syncAgentSessions
} from "../dist/index.js";

const TITLE = JSON.stringify({
  type: "title",
  v: 1,
  title: "🧩 CJK 标题",
  updatedAt: "2026-01-01T00:00:00Z",
  pad: "   "
});
const SESSION =
  '{"type":"session","version":3,"id":"omp-1","cwd":"/tmp/omp","timestamp":"2026-01-01T00:00:00Z"}';
const MESSAGE =
  '{"type":"message","timestamp":"2026-01-01T00:00:01Z","message":{"role":"user","content":[{"type":"text","text":"hello"}]}}';

test("repairs only the omp auto-title overflow shape", () => {
  for (const lost of [4, 7, 15]) {
    const damaged = [TITLE, SESSION.slice(lost), MESSAGE].join("\n") + "\n";
    assert.equal(
      repairOmpTitleOverflowContent(damaged),
      [TITLE, SESSION, MESSAGE].join("\n") + "\n"
    );
  }
  const healthy = [TITLE, SESSION, MESSAGE].join("\n") + "\n";
  assert.equal(repairOmpTitleOverflowContent(healthy), undefined);
  const unrelated = [TITLE, "not json", MESSAGE].join("\n") + "\n";
  assert.equal(repairOmpTitleOverflowContent(unrelated), undefined);
});

test("sync repairs a corrupted omp session header on disk and lists the session", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-omp-repair-"));
  try {
    const panelHome = path.join(root, "panel");
    const homes = {
      codexHome: path.join(root, "codex"),
      claudeHome: path.join(root, "claude"),
      antigravityHome: path.join(root, "agy"),
      grokHome: path.join(root, "grok"),
      opencodeHome: path.join(root, "opencode"),
      piHome: path.join(root, "pi"),
      primeHome: path.join(root, "prime"),
      ompHome: path.join(root, "omp"),
      cursorHome: path.join(root, "cursor"),
      cursorIdeUserDataHome: path.join(root, "cursor-ide-user"),
      almaHome: path.join(root, "alma")
    };
    await Promise.all(Object.values(homes).map((dir) => mkdir(dir, { recursive: true })));
    const file = path.join(homes.ompHome, "sessions", "-tmp-omp", "omp-1.jsonl");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, [TITLE, SESSION.slice(4), MESSAGE].join("\n") + "\n", "utf8");
    const dbPath = catalogDbPath(panelHome);
    await syncAgentSessions({
      dbPath,
      panelHome,
      stalePolicy: "off",
      pluginSettings: resolvePluginSettings(providerRegistry, (key) => homes[key])
    });

    const rows = await runSqliteJson(
      dbPath,
      "SELECT title, project_path FROM sessions WHERE provider = 'omp' AND agent_session_id = 'omp-1';"
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, "🧩 CJK 标题");
    assert.equal(rows[0].project_path, "/tmp/omp");
    assert.equal(await readFile(file, "utf8"), [TITLE, SESSION, MESSAGE].join("\n") + "\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("serializeOmpTitleSlot always produces exact 256 UTF-8 bytes", () => {
  const cases = [
    { title: "调查压缩错误", source: "user", updatedAt: "2026-12-25T07:30:29.584Z" },
    { title: "󰏘 ARCO: Plan Arco-style page redesign", source: "auto", updatedAt: "2026-12-25T02:17:29.038Z" },
    { title: "超长中文标题🎉".repeat(40), source: "user", updatedAt: "2026-12-25T07:30:29.584Z" },
    { title: "", source: undefined, updatedAt: "2026-12-25T07:30:29.584Z" }
  ];
  for (const input of cases) {
    const line = serializeOmpTitleSlot(input);
    assert.equal(Buffer.byteLength(line, "utf8"), OMP_TITLE_SLOT_BYTES);
    assert.ok(line.endsWith("\n"));
    const parsed = JSON.parse(line);
    assert.equal(parsed.type, "title");
    assert.equal(parsed.v, 1);
    assert.equal(parsed.updatedAt, input.updatedAt);
    assert.equal(typeof parsed.pad, "string");
    if (input.source) {
      assert.equal(parsed.source, input.source);
    } else {
      assert.equal("source" in parsed, false);
    }
  }
});

test("normalizeOmpTitleSlotContent and repairAndNormalizeOmpSessionFile heal non-256-byte slots", async () => {
  const validLine = serializeOmpTitleSlot({
    title: "Healthy title",
    source: "auto",
    updatedAt: "2026-12-25T07:30:29.584Z"
  });
  const healthy = validLine + SESSION + "\n" + MESSAGE + "\n";
  assert.equal(normalizeOmpTitleSlotContent(healthy), undefined);

  // Shrunk title line (as produced by legacy renameJsonlSession)
  const shrunk = [TITLE, SESSION, MESSAGE].join("\n") + "\n";
  const normalized = normalizeOmpTitleSlotContent(shrunk);
  assert.ok(normalized);
  const firstLine = normalized.slice(0, normalized.indexOf("\n") + 1);
  assert.equal(Buffer.byteLength(firstLine, "utf8"), OMP_TITLE_SLOT_BYTES);
  assert.equal(normalized.slice(firstLine.length), SESSION + "\n" + MESSAGE + "\n");

  const root = await mkdtemp(path.join(os.tmpdir(), "agent-resume-omp-norm-"));
  try {
    const file = path.join(root, "omp-1.jsonl");
    await writeFile(file, [TITLE, SESSION.slice(4), MESSAGE].join("\n") + "\n", "utf8");
    const result = await repairAndNormalizeOmpSessionFile(file);
    assert.ok(result);
    const onDisk = await readFile(file, "utf8");
    const diskFirst = onDisk.slice(0, onDisk.indexOf("\n") + 1);
    assert.equal(Buffer.byteLength(diskFirst, "utf8"), OMP_TITLE_SLOT_BYTES);
    assert.equal(onDisk.slice(diskFirst.length), SESSION + "\n" + MESSAGE + "\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
