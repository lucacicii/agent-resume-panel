#!/usr/bin/env node
// Deterministic performance benchmark for @agent-resume/core hot paths.
//
// Builds synthetic fixtures in a temp dir (100 projects / 2000 sessions / a
// 20MB JSONL transcript / 500 notes / 300 ACP sessions), then exercises the
// real library code (packages/core/dist) and prints a cold-vs-warm table:
//
//   node scripts/perf-bench.mjs           # run everything
//   node scripts/perf-bench.mjs --keep    # keep fixture dir for debugging
//   node scripts/perf-bench.mjs --target-core /path/to/core/dist/index.js
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const keep = argv.includes("--keep");
const targetCoreIndex = argv.includes("--target-core")
  ? argv[argv.indexOf("--target-core") + 1]
  : undefined;

let core;
try {
  const coreSpecifier = targetCoreIndex
    ? pathToFileURL(path.resolve(targetCoreIndex)).href
    : new URL("../packages/core/dist/index.js", import.meta.url).href;
  core = await import(coreSpecifier);
} catch {
  console.error("core dist not found. Run `pnpm run compile` first (or pass a valid --target-core).");
  process.exit(1);
}
const root = await fs.mkdtemp(path.join(os.tmpdir(), "arp-perf-bench-"));
const claudeHome = path.join(root, "claude");
const panelHome = path.join(root, "panel");
const dbPath = path.join(root, "catalog.db");
const indexDbPath = path.join(root, "search.db");
const antigravityHome = path.join(root, "antigravity");
try {

// ---------------------------------------------------------------- fixtures

const PROJECT_COUNT = 100;
const TRANSCRIPTS_PER_PROJECT = 20;
const TURNS_PER_TRANSCRIPT = 20;
const BIG_TURNS = 10_000; // ~20MB JSONL transcript
const NOTE_COUNT = 500;
const ACP_SESSION_COUNT = 300;

const iso = (ms) => new Date(ms).toISOString();

function claudeProjectDir(index) {
  // Encoded cwd form: -Users-bench-project-000 → /Users/bench/project/000
  return `-Users-bench-project-${String(index).padStart(3, "0")}`;
}

function claudeTurnLines(sessionId, projectDir, baseMs, turnIndex, options = {}) {
  const cjk = turnIndex % 4 === 0 ? " 性能优化讨论：重构索引管线，降低同步延迟。" : "";
  const kind = options.big ? ` deep-dive ${turnIndex}` : "";
  const filler = "x".repeat(options.big ? 1800 : 1200);
  const user = {
    type: "user",
    sessionId,
    cwd: `/${projectDir.slice(1).replaceAll("-", "/")}`,
    gitBranch: "main",
    version: "opus-4",
    timestamp: iso(baseMs + turnIndex * 60_000),
    message: { role: "user", content: `performance tuning question ${turnIndex} for ${projectDir}${kind}${cjk} ${filler}` }
  };
  const assistant = {
    type: "assistant",
    sessionId,
    cwd: `/${projectDir.slice(1).replaceAll("-", "/")}`,
    timestamp: iso(baseMs + turnIndex * 60_000 + 30_000),
    message: { role: "assistant", content: `optimized the reconcile loop for ${projectDir} turn ${turnIndex}${cjk}` }
  };
  return [JSON.stringify(user), JSON.stringify(assistant)];
}

async function buildClaudeFixtures() {
  const projectsRoot = path.join(claudeHome, "projects");
  let nextBase = Date.parse("2026-01-01T00:00:00Z");
  let sessionCount = 0;
  for (let p = 0; p < PROJECT_COUNT; p++) {
    const projectDir = claudeProjectDir(p);
    const dir = path.join(projectsRoot, projectDir);
    await fs.mkdir(dir, { recursive: true });
    const perProject = p === 0 ? TRANSCRIPTS_PER_PROJECT + 1 : TRANSCRIPTS_PER_PROJECT;
    for (let s = 0; s < perProject; s++) {
      const sessionId = `bench-claude-${String(sessionCount++).padStart(5, "0")}`;
      const baseMs = nextBase;
      nextBase += 60_000;
      const big = p === 0 && s === 0;
      const turns = big ? BIG_TURNS : TURNS_PER_TRANSCRIPT;
      const parts = [];
      for (let t = 0; t < turns; t++) {
        parts.push(...claudeTurnLines(sessionId, projectDir, baseMs, t, { big }));
      }
      await fs.writeFile(path.join(dir, `${sessionId}.jsonl`), parts.join("\n") + "\n", "utf8");
    }
  }
  const history = [];
  for (let i = 0; i < 200; i++) {
    history.push(JSON.stringify({
      sessionId: `bench-claude-${String(i).padStart(5, "0")}`,
      display: `tuning session ${i}`,
      project: `/Users/bench/project/${String(i % PROJECT_COUNT).padStart(3, "0")}`,
      // Real Claude history.jsonl carries epoch-ms numbers, not ISO strings.
      timestamp: Date.parse("2026-01-01T00:00:00Z") + i * 60_000
    }));
  }
  await fs.writeFile(path.join(claudeHome, "history.jsonl"), history.join("\n") + "\n", "utf8");
  await fs.mkdir(path.join(antigravityHome, "conversations"), { recursive: true });
  return { sessionCount };
}

function noteDocument(index, work) {
  const front = [
    "---",
    `id: bench-note-${String(index).padStart(4, "0")}`,
    work ? "work: true" : "",
    work ? "next: finish benchmark fixture" : "",
    "---"
  ].filter(Boolean).join("\n");
  const body = [
    `# Bench note ${index}`,
    "",
    `performance observations for project ${index % PROJECT_COUNT}.`,
    index % 5 === 0 ? "性能优化：批量事务与预编译语句。" : "",
    "x".repeat(2400)
  ].filter(Boolean).join("\n");
  return `${front}\n\n${body}\n`;
}

async function buildNotesFixtures() {
  const library = path.join(panelHome, "notes", "library");
  const writes = [];
  for (let i = 0; i < NOTE_COUNT; i++) {
    const work = i % 10 === 0;
    const target = i < 100
      ? path.join(library, `bench-note-${String(i).padStart(4, "0")}.md`)
      : path.join(
          panelHome,
          "notes",
          "projects",
          claudeProjectDir(i % PROJECT_COUNT),
          `bench-note-${String(i).padStart(4, "0")}.md`
        );
    writes.push((async () => {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, noteDocument(i, work), "utf8");
    })());
  }
  await Promise.all(writes);
}

// ------------------------------------------------------------------ runner

const results = [];
async function measure(name, fn) {
  const t0 = performance.now();
  const value = await fn();
  const ms = performance.now() - t0;
  results.push({ name, ms, value });
  return value;
}

function syncOptions() {
  return {
    dbPath,
    panelHome,
    codexHome: path.join(root, "codex"),
    claudeHome,
    antigravityHome,
    grokHome: path.join(root, "grok"),
    opencodeHome: path.join(root, "opencode"),
    piHome: path.join(root, "pi"),
    primeHome: path.join(root, "prime"),
    ompHome: path.join(root, "omp"),
    cursorHome: path.join(root, "cursor"),
    cursorIdeUserDataHome: path.join(root, "cursor-ide"),
    almaHome: path.join(root, "alma"),
    stalePolicy: "off",
    showArchivedCodex: true,
    showArchivedOpenCode: true,
    showSubagentCodex: true,
    showSubagentClaude: true,
    showSubagentGrok: true,
    showSubagentOpenCode: true,
    showSubagentPi: true,
    showSubagentPrime: true,
    showSubagentOmp: true,
    showArchivedCursorIde: true,
    showSubagentCursorIde: true,
    showIncognitoAlma: true,
    showSubagentAlma: true,
    showTempWorkspaceAlma: true
  };
}

async function searchQuery(query, extra = {}) {
  return core.queryUnifiedSearch({
    indexDbPath,
    query,
    archiveScope: "all",
    snippetChars: 140,
    maxSnippets: 2,
    sessionsPage: { offset: 0, limit: 20 },
    acpPage: { offset: 0, limit: 20 },
    notesPage: { offset: 0, limit: 20 },
    ...extra
  });
}

async function timeQuery(label, query, runs = 20) {
  let total = 0;
  let hits = 0;
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    const result = await searchQuery(query);
    total += performance.now() - t0;
    hits = result.sessions.total + result.acp.total + result.notes.total;
  }
  results.push({ name: `query: ${label}`, ms: total / runs, value: `${hits} hits (avg of ${runs})` });
}

// -------------------------------------------------------------------- main

const bigTranscript = path.join(
  claudeHome,
  "projects",
  claudeProjectDir(0),
  "bench-claude-00000.jsonl"
);

console.log(`fixture root: ${root}`);
const { sessionCount } = await measure("build fixtures", async () => {
  const built = await buildClaudeFixtures();
  await buildNotesFixtures();
  return built;
});
console.log(`sessions: ${sessionCount}, notes: ${NOTE_COUNT}, big transcript: ${((await fs.stat(bigTranscript)).size / 1e6).toFixed(1)}MB`);

// 1. Catalog sync: cold = parse everything, warm = signature hits only.
const sync1 = await measure("catalog sync (cold)", () => core.syncAgentSessions(syncOptions()));
const sync2 = await measure("catalog sync (warm)", () => core.syncAgentSessions(syncOptions()));

// 2. Project reconcile graph over the synced sessions.
const recon1 = await measure("project reconcile (cold)", () =>
  core.reconcileProjectsFromSessions(dbPath, { machineId: "bench-machine" })
);
const recon2 = await measure("project reconcile (warm)", () =>
  core.reconcileProjectsFromSessions(dbPath, { machineId: "bench-machine" })
);

// 3. Notes reconcile: cold = scan + index 500 notes, warm = no-op skips.
await measure("notes reconcile (cold)", () => core.reconcileNotesIndex(dbPath, panelHome));
await measure("notes reconcile (warm)", () => core.reconcileNotesIndex(dbPath, panelHome));

// 4. ACP store: inserts (new) then updates (append path) then load.
const acpRecords = Array.from({ length: ACP_SESSION_COUNT }, (_, i) => ({
  id: `bench-acp-${String(i).padStart(4, "0")}`,
  title: `ACP session ${i}`,
  projectPath: `/Users/bench/project/${String(i % PROJECT_COUNT).padStart(3, "0")}`,
  provider: "grok",
  acpSessionId: `acp-${i}`,
  createdAt: Date.parse("2026-01-01T00:00:00Z") + i * 1000,
  updatedAt: Date.parse("2026-01-01T00:00:00Z") + i * 1000,
  messageCount: i % 25
}));
await measure("acp store inserts (300)", async () => {
  for (const record of acpRecords) {
    await core.insertAcpSessionRecord(panelHome, record);
  }
});
await measure("acp store updates (300 appends)", async () => {
  for (const record of acpRecords) {
    await core.insertAcpSessionRecord(panelHome, { ...record, updatedAt: record.updatedAt + 1, messageCount: record.messageCount + 1 });
  }
});
await measure("acp store load (600 lines)", () => core.loadAcpSessionRecords(panelHome));

// 5. Search index: cold parses every transcript (incl. 20MB) + notes;
//    warm = signature skips; append = incremental parse of 100 added turns.
const searchSync = () => core.syncSearchIndex({
  catalogDbPath: dbPath,
  indexDbPath,
  panelHome,
  antigravityHome,
  maxBodyChars: 512_000
});
const search1 = await measure("search index (cold)", searchSync);
const search2 = await measure("search index (warm)", searchSync);
const appendBlob = [];
for (let t = 0; t < 50; t++) {
  appendBlob.push(...claudeTurnLines("bench-claude-00000", claudeProjectDir(0), Date.parse("2026-02-01T00:00:00Z") + t * 60_000, BIG_TURNS + t, { big: false }));
}
await fs.appendFile(bigTranscript, appendBlob.join("\n") + "\n", "utf8");
const search3 = await measure("search index (100KB append, incremental)", searchSync);

// 6. Query hot paths over the warm index.
await timeQuery("browse (empty)", "");
await timeQuery("trigram 'performance'", "performance");
await timeQuery("cjk '性能优化'", "性能优化");
await timeQuery("short term 'tu'", "tu");
await timeQuery("fuzzy 'prfrmnc'", "prfrmnc", 5);

// 7. get_session transcript slice on the 20MB transcript (head view).
const refs = JSON.stringify({ kind: "jsonl", paths: [bigTranscript] });
const slice = () => core.readSessionTranscriptSlice({
  panelHome,
  antigravityHome,
  provider: "claude",
  sessionId: "bench-claude-00000",
  transcriptRefsRaw: refs,
  maxChars: 8000,
  maxTurns: 10
});
const sliceCold = await measure("transcript slice 20MB (cold)", slice);
const sliceWarm = await measure("transcript slice 20MB (warm cache)", slice);

// ------------------------------------------------------------------ report

function fmt(value) {
  if (typeof value === "number") {
    return value >= 1000 ? `${(value / 1000).toFixed(2)}s` : `${value.toFixed(1)}ms`;
  }
  return String(value);
}

const widths = {
  name: Math.max("benchmark".length, ...results.map((r) => r.name.length)),
  cold: 12,
  warm: 12,
  detail: 30
};
const header = `${"benchmark".padEnd(widths.name)}  ${"cold".padStart(widths.cold)}  ${"warm".padStart(widths.warm)}  detail`;
const coldByName = new Map([
  ["catalog sync (warm)", "catalog sync (cold)"],
  ["project reconcile (warm)", "project reconcile (cold)"],
  ["notes reconcile (warm)", "notes reconcile (cold)"],
  ["search index (warm)", "search index (cold)"],
  ["transcript slice 20MB (warm cache)", "transcript slice 20MB (cold)"]
]);

console.log("\n" + header);
console.log("-".repeat(header.length));
for (const row of results) {
  const coldName = coldByName.get(row.name);
  let coldCell = "";
  let ratio = "";
  if (coldName) {
    const coldRow = results.find((r) => r.name === coldName);
    if (coldRow && row.ms > 0) {
      coldCell = fmt(coldRow.ms);
      ratio = `${(coldRow.ms / row.ms).toFixed(1)}x`;
    }
  }
  const detail = ratio
    ? `${ratio} faster`
    : typeof row.value === "string" || typeof row.value === "number"
      ? String(row.value)
      : "";
  console.log(
    `${row.name.padEnd(widths.name)}  ${coldCell.padStart(widths.cold)}  ${fmt(row.ms).padStart(widths.warm)}  ${detail}`
  );
}

const totals = {
  sessions: sync1.sessionCount,
  projects: recon1.projectCount,
  searchDocs: search1.totalDocs,
  searchIncremental: search3.updatedDocs
};
console.log("\nfixtures: " + JSON.stringify(totals));
} finally {
  core.closeSearchReadConnections?.(indexDbPath);
  core.resetSearchIndexSchemaCache?.(indexDbPath);
  if (!keep) {
    await fs.rm(root, { recursive: true, force: true });
  } else {
    console.log(`fixtures kept at ${root}`);
  }
}
