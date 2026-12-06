#!/usr/bin/env node
// Extension Host perf benchmark + regression assertions (perf-100x phase 2).
//
// Loads the REAL compiled modules from apps/extension/out/ under plain Node by stubbing
// the "vscode" module (Module._load patch), drives them at synthetic scale, and asserts
// the perf invariants this branch introduced:
//   1. SessionStatusService.getProjectHighestState  — cold tick vs memoized index
//   2. matcher.normalizeDirPath / projectFilter.matchesProjectScope — realpath caches
//   3. mcp/configWriters.detectMcpClients — cold scan vs 60s TTL cache hit
//   4. menu context updates — webview mode skips setContext entirely; tree mode diffs
//      unchanged keys to 0 IPC on repeat
//   5. herdr/hcClient — JSON-RPC response delivered in many small socket chunks
//   6. sidebar payload bytes — full state vs statics-omitted vs statusPatch
//
// Usage: node apps/extension/scripts/ext-perf-bench.mjs
// Exit code 0 when every assertion passes, 1 otherwise (CI regression gate).

import Module from "node:module";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as net from "node:net";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXT_ROOT = path.dirname(SCRIPT_DIR); // apps/extension (holds package.json + locales/)
const OUT = path.join(EXT_ROOT, "out");

// ---------------------------------------------------------------------------
// vscode stub
// ---------------------------------------------------------------------------

let sidebarViewMode = "webview"; // mutated by the menu-context scenario
const setContextCalls = [];

function makeUri(fsPathValue) {
  return {
    fsPath: fsPathValue,
    path: fsPathValue,
    scheme: "file",
    toString() {
      return `file://${fsPathValue}`;
    },
    with() {
      return makeUri(fsPathValue);
    }
  };
}

const disposables = [];
function stubDisposable() {
  const d = { disposed: false, dispose() { this.disposed = true; } };
  disposables.push(d);
  return d;
}

class StubEventEmitter {
  constructor() { this.listeners = []; }
  get event() {
    return (listener) => {
      this.listeners.push(listener);
      return stubDisposable();
    };
  }
  fire(value) {
    for (const listener of [...this.listeners]) listener(value);
  }
  dispose() { this.listeners = []; }
}

function makeStorage() {
  const map = new Map();
  return {
    get: (key, fallback) => (map.has(key) ? map.get(key) : fallback),
    update: async (key, value) => { map.set(key, value); },
    keys: () => [...map.keys()],
    _map: map
  };
}

function makeExtensionContext() {
  return {
    extensionUri: makeUri(EXT_ROOT),
    extensionPath: EXT_ROOT,
    globalState: makeStorage(),
    workspaceState: makeStorage(),
    subscriptions: [],
    secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} }
  };
}

const configStub = {
  get: (key, fallback) => (key === "sidebarViewMode" ? sidebarViewMode : fallback),
  update: async () => {},
  has: () => true,
  // readAgentResumeSetting (llm/config -> settings/panelSettingsFile) reads
  // inspected.globalValue / workspaceValue, so return the real shape.
  inspect: (key) => ({
    key,
    globalValue: undefined,
    workspaceValue: undefined,
    workspaceFolderValue: undefined,
    globalLanguageValue: undefined
  })
};

const vscodeStub = {
  __esModule: true,
  default: undefined, // set below (circular reference)
  EventEmitter: StubEventEmitter,
  Disposable: { from: (x) => x },
  ThemeIcon: class ThemeIcon {
    constructor(value) { this.value = value; this.id = value; }
  },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
  ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  env: { language: "en", appName: "arp-bench", uriScheme: "vscode", isNewAppInstall: false },
  extensions: { getExtension: () => undefined },
  commands: {
    registerCommand: () => stubDisposable(),
    executeCommand: async (cmd, ...args) => {
      if (cmd === "setContext") setContextCalls.push(args[0]);
      return undefined;
    }
  },
  workspace: {
    getConfiguration: () => configStub,
    getWorkspaceFolders: () => [],
    onDidChangeConfiguration: () => stubDisposable(),
    onDidChangeWorkspaceFolders: () => stubDisposable(),
    onDidSaveTextDocument: () => stubDisposable(),
    createFileSystemWatcher: () => ({
      onDidChange: () => stubDisposable(),
      onDidCreate: () => stubDisposable(),
      onDidDelete: () => stubDisposable(),
      dispose() {}
    }),
    findFiles: async () => [],
    fs: { readFile: async () => new Uint8Array(), writeFile: async () => {} }
  },
  window: {
    createOutputChannel: () => ({
      appendLine() {}, append() {}, show() {}, hide() {}, dispose() {}
    }),
    createStatusBarItem: () => ({
      text: "", tooltip: undefined, command: undefined, show() {}, hide() {}, dispose() {}
    }),
    showInformationMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    showErrorMessage: async () => undefined,
    onDidChangeActiveTextEditor: () => stubDisposable(),
    activeTextEditor: undefined
  },
  Uri: {
    joinPath: (base, ...segments) => makeUri(path.join(base.fsPath, ...segments)),
    file: (p) => makeUri(p),
    parse: (s) => makeUri(s)
  }
};

const origModuleLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "vscode") return vscodeStub;
  return origModuleLoad.call(this, request, parent, isMain);
};

// ---------------------------------------------------------------------------
// Module loading (resolution base = out/, so "@agent-resume/core/..." resolves
// through apps/extension/node_modules like in the real Extension Host)
// ---------------------------------------------------------------------------

vscodeStub.default = vscodeStub; // ESM-style default import parity

const requireOut = createRequire(path.join(OUT, "_bench-resolver.js"));
const { SessionStatusService } = requireOut(path.join(OUT, "status", "sessionStatusService.js"));
const { HerdrSessionTracker } = requireOut(path.join(OUT, "herdr", "herdrSessionTracker.js"));
const { HcClient } = requireOut(path.join(OUT, "herdr", "hcClient.js"));
const matcher = requireOut(path.join(OUT, "herdr", "matcher.js"));
const projectFilter = requireOut(path.join(OUT, "filter", "projectFilter.js"));
const configWriters = requireOut(path.join(OUT, "mcp", "configWriters.js"));
const sessionMenu = requireOut(path.join(OUT, "menu", "sessionContextMenu.js"));
const projectMenu = requireOut(path.join(OUT, "menu", "projectContextMenu.js"));
const { getSidebarPanelUiStrings } = requireOut(path.join(OUT, "webview", "uiStrings.js"));
const { buildWebviewAgentIconMap } = requireOut(path.join(OUT, "icons", "agentIcons.js"));
const { SidebarWebviewProvider } = requireOut(path.join(OUT, "sidebar", "sidebarWebviewProvider.js"));

// ---------------------------------------------------------------------------
// Timing helpers
// ---------------------------------------------------------------------------

function nowMs() {
  return Number(process.hrtime.bigint() / 1000n) / 1000;
}

/** Runs fn (sync) `rounds` times after `warmup` unmeasured runs; returns median/min. */
function benchSync(fn, { rounds = 20, warmup = 2 } = {}) {
  for (let i = 0; i < warmup; i += 1) fn();
  const samples = [];
  for (let i = 0; i < rounds; i += 1) {
    const started = process.hrtime.bigint();
    fn();
    samples.push(Number(process.hrtime.bigint() - started) / 1e6);
  }
  samples.sort((a, b) => a - b);
  return { median: samples[Math.floor(samples.length / 2)], min: samples[0], max: samples[samples.length - 1] };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

const results = [];
function record(scenario, metric, value, unit, assertion = "report") {
  results.push({ scenario, metric, value, unit, assertion });
}
const failures = [];
function check(label, fn) {
  try {
    fn();
    record(label, "assert", "PASS", "", "hard");
  } catch (error) {
    failures.push(`${label}: ${error.message}`);
    record(label, "assert", "FAIL", "", "hard");
  }
}

// ---------------------------------------------------------------------------
// Scenario 1 — SessionStatusService.getProjectHighestState at scale
// 100 projects x 50 live terminals x 2000 recorded sessions
// ---------------------------------------------------------------------------

const HC_SESSIONS_STATE_KEY = "agentResume.herdrSessions.v1"; // HERDR_SESSIONS_STATE_KEY

function runStatusServiceScenario(tmpRoot) {
  const projects = Array.from({ length: 100 }, (_, i) => {
    const dir = path.join(tmpRoot, "proj-" + i);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  });

  const agentStates = ["working", "idle", "done", "blocked", "error"];
  const terminals = Array.from({ length: 50 }, (_, i) => ({
    address: `tty-${i}`,
    name: `agent-${i}`,
    title: `claude — task ${i}`,
    argv: ["claude"],
    cwd: projects[i % projects.length],
    state: "live",
    created_ms: Date.now() - i * 1000,
    cols: 120,
    rows: 40,
    keep: false,
    labels: { "herdr.space": "space-1" },
    status: {
      state: agentStates[i % agentStates.length],
      msg: "running task",
      progress: (i % 10) / 10,
      title: `task ${i}`
    }
  }));

  const context = makeExtensionContext();
  const recorded = {};
  for (let i = 0; i < 2000; i += 1) {
    recorded[`claude:rec-${i}`] = { provider: "claude", id: `rec-${i}`, updatedAt: Date.now() - i };
  }
  context.globalState._map.set(HC_SESSIONS_STATE_KEY, recorded);

  // Hermetic running-session lookup: no `ps` spawns from the benchmark.
  const lookupStub = { record: () => undefined, resolve: () => undefined, warm: async () => {} };
  const tracker = new HerdrSessionTracker(context, "", lookupStub);
  // Inject the synthetic terminal snapshot (private at compile time, reachable in JS)
  // and mark the daemon available — same shape a live bridge sync produces.
  tracker.setTerminals(terminals);
  tracker.daemonAvailable = true;

  const acpTrackerStub = {
    onDidChange: () => stubDisposable(),
    getActiveEntries: () => []
  };
  const service = new SessionStatusService({
    herdrTracker: tracker,
    acpTracker: acpTrackerStub,
    isHerdrEnabled: () => true
  });

  const resetStatusCaches = () => {
    // Cache reset = the change tick after a status event; private fields, JS runtime.
    service.activeEntriesCache = undefined;
    service.summaryCache = undefined;
    service.projectStateCache = undefined;
  };
  const queryAllProjects = () => {
    let hits = 0;
    for (const project of projects) {
      if (service.getProjectHighestState(project) !== undefined) hits += 1;
    }
    return hits;
  };

  // Cold: exactly one full rebuild (entries + normalized index) then 100 lookups.
  resetStatusCaches();
  const coldHits = queryAllProjects();
  const cold = benchSync(() => {
    resetStatusCaches();
    queryAllProjects();
  }, { rounds: 10, warmup: 0 });
  // Warm: entries + index memoized from the tick that just ran.
  const warmHits = queryAllProjects();
  const warm = benchSync(() => queryAllProjects(), { rounds: 50, warmup: 2 });

  record("status:getProjectHighestState", "cold tick (100 projects, rebuild)",
    cold.median.toFixed(2), "ms", "report");
  record("status:getProjectHighestState", "warm tick (memoized)",
    warm.median.toFixed(3), "ms", "report");
  record("status:getProjectHighestState", "speedup", (cold.median / warm.median).toFixed(1) + "x", "", "report");
  record("status:getProjectHighestState", "active entries built", String(50), "entries", "report");

  check("status: warm < cold", () => assert.ok(warm.median < cold.median,
    `warm ${warm.median.toFixed(3)}ms should beat cold ${cold.median.toFixed(2)}ms`));
  check("status: warm hits == cold hits > 0", () => {
    assert.ok(coldHits > 0, "expected project states to resolve, got 0");
    assert.equal(warmHits, coldHits, "memoized tick returned different hits");
  });
  check("status: summary available", () => {
    service.summaryCache = undefined;
    const summary = service.getSummary();
    assert.ok(summary && typeof summary === "object", "getSummary returned nothing");
    assert.ok(typeof summary.totalActive === "number" && summary.totalActive > 0, `expected totalActive > 0, got ${summary.totalActive}`);
  });

  return { service, tracker };
}

// ---------------------------------------------------------------------------
// Scenario 2 — matcher.normalizeDirPath + projectFilter.matchesProjectScope
// ---------------------------------------------------------------------------

function runPathCacheScenario(tmpRoot) {
  // 1000 distinct real directories: each normalizeDirPath call is a unique realpath.
  const dirs = Array.from({ length: 1000 }, (_, i) => {
    const dir = path.join(tmpRoot, "norm", `d${i}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  });
  const normalizeAll = () => {
    let len = 0;
    for (const dir of dirs) len += matcher.normalizeDirPath(dir).length;
    return len;
  };

  matcher.clearNormalizeDirPathCache();
  normalizeAll(); // cold fill (measured)
  const cold = benchSync(() => {
    matcher.clearNormalizeDirPathCache();
    normalizeAll();
  }, { rounds: 8, warmup: 0 });
  const warm = benchSync(normalizeAll, { rounds: 50, warmup: 2 });

  record("matcher:normalizeDirPath", "cold (1000 realpath calls)", cold.median.toFixed(2), "ms", "report");
  record("matcher:normalizeDirPath", "warm (TTL cache hits)", warm.median.toFixed(3), "ms", "report");
  record("matcher:normalizeDirPath", "speedup", (cold.median / warm.median).toFixed(1) + "x", "", "report");
  check("matcher: warm < cold", () => assert.ok(warm.median < cold.median,
    `warm ${warm.median.toFixed(3)}ms should beat cold ${cold.median.toFixed(2)}ms`));

  // projectFilter: symlinked roots exercise the fast-path miss -> cached realpath path.
  const pfRoot = path.join(tmpRoot, "pf-root");
  const pfReal = path.join(pfRoot, "real-target");
  fs.mkdirSync(pfReal, { recursive: true });
  // realpaths resolve the full target path, so the files must exist behind the links.
  for (let r = 0; r < 10; r += 1) {
    fs.writeFileSync(path.join(pfReal, `f${r}.ts`), "// bench\n");
  }
  const linkedDirs = Array.from({ length: 100 }, (_, i) => {
    const link = path.join(pfRoot, `link-${i}`);
    try { fs.symlinkSync(pfReal, link, "dir"); } catch { /* exists */ }
    return link;
  });
  const scope = projectFilter.buildProjectFilterScope([pfReal]);

  // Direct (fast-path, string compare only) vs symlink (realpath) vs symlink-warm.
  const directTargets = Array.from({ length: 1000 }, (_, i) => path.join(pfReal, `f${i}.ts`));
  const linkTargets = [];
  for (let r = 0; r < 10; r += 1) {
    for (const link of linkedDirs) linkTargets.push(path.join(link, `f${r}.ts`));
  }

  const runMatches = (targets) => {
    let hits = 0;
    for (const target of targets) if (projectFilter.matchesProjectScope(target, scope)) hits += 1;
    return hits;
  };
  const directMs = benchSync(() => runMatches(directTargets), { rounds: 50, warmup: 1 });
  runMatches(linkTargets); // cold realpath fill for every symlink
  const linkWarm = benchSync(() => runMatches(linkTargets), { rounds: 50, warmup: 1 });

  record("projectFilter:matchesProjectScope", "fast-path direct (1000 calls)",
    directMs.median.toFixed(3), "ms", "report");
  record("projectFilter:matchesProjectScope", "symlink targets warm (1000 calls, 100 dirs)",
    linkWarm.median.toFixed(3), "ms", "report");
  check("projectFilter: direct paths all match", () => {
    assert.equal(runMatches(directTargets), 1000, "fast path should match every direct target");
  });
  check("projectFilter: symlinked paths all match", () => {
    assert.equal(runMatches(linkTargets), 1000, "realpath path should match every symlinked target");
  });
}

// ---------------------------------------------------------------------------
// Scenario 3 — mcp/configWriters.detectMcpClients cold vs TTL cache
// ---------------------------------------------------------------------------

function runMcpDetectScenario() {
  const env = { homeDir: os.homedir(), platform: process.platform };
  configWriters.clearMcpDetectionCache();
  const coldStart = process.hrtime.bigint();
  const coldResult = configWriters.detectMcpClients(env);
  const coldMs = Number(process.hrtime.bigint() - coldStart) / 1e6;
  const warmSamples = [];
  let warmResult;
  for (let i = 0; i < 10; i += 1) {
    const started = process.hrtime.bigint();
    warmResult = configWriters.detectMcpClients(env);
    warmSamples.push(Number(process.hrtime.bigint() - started) / 1e6);
  }

  record("mcp:detectMcpClients", "cold fs scan", coldMs.toFixed(2), "ms", "report");
  record("mcp:detectMcpClients", "warm (TTL cache hit)", median(warmSamples).toFixed(4), "ms", "report");
  check("mcp: warm result identical to cold", () => {
    assert.deepEqual(warmResult, coldResult, "cached detection drifted from cold scan");
  });
  check("mcp: warm < cold", () => assert.ok(median(warmSamples) < coldMs,
    `warm ${median(warmSamples).toFixed(4)}ms should beat cold ${coldMs.toFixed(2)}ms`));
}

// ---------------------------------------------------------------------------
// Scenario 4 — menu context updates (setContext IPC counts)
// ---------------------------------------------------------------------------

async function runMenuContextScenario() {
  const sessionMain = sessionMenu.ALL_SESSION_MENU_ACTIONS.slice(0, 3);
  const projectMain = projectMenu.ALL_PROJECT_MENU_ACTIONS.slice(0, 3);

  // Webview-only mode: contexts are pure startup cost, must be skipped entirely.
  sidebarViewMode = "webview";
  setContextCalls.length = 0;
  await sessionMenu.applySessionMenuContext(sessionMain);
  await projectMenu.applyProjectMenuContext(projectMain);
  const webviewCalls = setContextCalls.length;

  // Tree mode: first apply writes the full key set; an identical repeat must write 0.
  sidebarViewMode = "tree";
  setContextCalls.length = 0;
  await sessionMenu.applySessionMenuContext(sessionMain);
  await projectMenu.applyProjectMenuContext(projectMain);
  const firstApply = setContextCalls.length;
  setContextCalls.length = 0;
  await sessionMenu.applySessionMenuContext(sessionMain);
  await projectMenu.applyProjectMenuContext(projectMain);
  const repeatApply = setContextCalls.length;
  // A real change writes only the differing keys.
  setContextCalls.length = 0;
  await sessionMenu.applySessionMenuContext(sessionMenu.ALL_SESSION_MENU_ACTIONS.slice(0, 4));
  const changedApply = setContextCalls.length;

  record("menu:setContext", "webview mode writes", String(webviewCalls), "IPC calls", "report");
  record("menu:setContext", "tree mode first apply", String(firstApply), "IPC calls", "report");
  record("menu:setContext", "tree mode identical repeat", String(repeatApply), "IPC calls", "report");
  record("menu:setContext", "tree mode changed value", String(changedApply), "IPC calls", "report");

  check("menu: webview mode does 0 setContext calls", () => {
    assert.equal(webviewCalls, 0, `webview mode issued ${webviewCalls} setContext calls`);
  });
  check("menu: tree first apply writes keys", () => {
    assert.ok(firstApply > 0, "tree mode first apply wrote nothing");
  });
  check("menu: tree identical repeat does 0 IPC", () => {
    assert.equal(repeatApply, 0, `unchanged repeat issued ${repeatApply} setContext calls`);
  });
  check("menu: changed value writes >= 1 key", () => {
    assert.ok(changedApply >= 1, "real change wrote no context");
  });
}

// ---------------------------------------------------------------------------
// Scenario 5 — hcClient chunk framing over a fake UDS server
// ---------------------------------------------------------------------------

async function runHcClientScenario(tmpRoot) {
  const socketPath = path.join(tmpRoot, "hc.sock");
  const PAYLOAD = { stdout: "x".repeat(1024 * 1024), lines: 16384, ok: true };
  const responseLine = Buffer.from(
    JSON.stringify({ jsonrpc: "2.0", id: 0, result: PAYLOAD }) + "\n"
  );

  const server = net.createServer((socket) => {
    socket.on("data", () => {}); // drain the request
    // Deliver the ~1MB response in 1KB chunks on successive ticks so the client's
    // cross-chunk newline scan and Buffer.concat path are both exercised.
    let offset = 0;
    const CHUNK = 1024;
    const step = () => {
      if (offset >= responseLine.length || socket.destroyed) return;
      const end = Math.min(offset + CHUNK, responseLine.length);
      socket.write(responseLine.subarray(offset, end));
      offset = end;
      setImmediate(step);
    };
    step();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  const client = new HcClient(socketPath);
  const roundTrips = [];
  let lastResult;
  try {
    for (let i = 0; i < 15; i += 1) {
      const started = process.hrtime.bigint();
      lastResult = await client.call("bench/status", {});
      roundTrips.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
  } finally {
    server.close();
    try { fs.unlinkSync(socketPath); } catch { /* already gone */ }
  }

  const p50 = median(roundTrips);
  const sorted = [...roundTrips].sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];

  record("herdr:hcClient", "1MB response in 1KB chunks p50", p50.toFixed(2), "ms", "report");
  record("herdr:hcClient", "p95", p95.toFixed(2), "ms", "report");
  record("herdr:hcClient", "round-trips", String(roundTrips.length), "calls", "report");
  check("hcClient: chunked response parses correctly", () => {
    assert.ok(lastResult && lastResult.ok === true, "result missing");
    assert.equal(lastResult.stdout.length, 1024 * 1024, "payload truncated across chunks");
    assert.equal(lastResult.lines, 16384, "payload fields corrupted");
  });
}

// ---------------------------------------------------------------------------
// Scenario 6 — sidebar payload bytes: full state vs statics-omitted vs statusPatch
// ---------------------------------------------------------------------------

function runPayloadScenario() {
  const uiStrings = getSidebarPanelUiStrings();

  // Real icon builder; the webview stub returns a realistic-length webview resource URL
  // so byte counts approximate production.
  const WEBVIEW_BASE = "https://file%2B0000.vscoderesource.vscode-cdn.net/Users/dev/arp";
  const stubWebview = { asWebviewUri: (uri) => `${WEBVIEW_BASE}${uri.fsPath}` };
  const providerIcons = buildWebviewAgentIconMap(stubWebview, makeUri(EXT_ROOT));

  // buildMenuConfig is private; call it on a bare prototype instance — it only reads
  // workspace config + the real menu label/i18n modules.
  const provider = Object.create(SidebarWebviewProvider.prototype);
  const menuConfig = provider.buildMenuConfig();

  const staticsBytes = Buffer.byteLength(
    JSON.stringify({ uiStrings, providerIcons, menuConfig })
  );

  // Representative session DTOs (SidebarSessionDto shape) and project DTOs.
  const makeSession = (i) => ({
    provider: "claude",
    id: `sess-${i}`,
    projectPath: `/Users/dev/work/project-${i % 12}`,
    label: `Fix pagination in the settings table (#${i})`,
    description: `project-${i % 12} · 2h ago`,
    tooltip: `Fix pagination in the settings table (#${i})\nproject-${i % 12} · updated 2h ago`,
    gtdStatusLabel: i % 3 === 0 ? "In Progress" : undefined,
    hasNote: i % 5 === 0,
    runtimeStatus: i % 4 === 0
      ? { source: "herdr", state: "working", detail: "running task", progress: "42%" }
      : undefined,
    canHandoff: true,
    panelArchived: false
  });
  const sessions = Array.from({ length: 60 }, (_, i) => makeSession(i));
  const projects = Array.from({ length: 12 }, (_, i) => ({
    key: `project-${i}`,
    projectPath: `/Users/dev/work/project-${i}`,
    displayName: `project-${i}`,
    sessionCount: 5,
    favorited: i < 2,
    hasNote: false,
    tooltip: `project-${i} · 5 sessions`,
    sortMode: "recent",
    expanded: true,
    sessions: sessions.slice(i * 5, i * 5 + 5),
    remaining: 0
  }));

  const sessionsTab = {
    recent: { items: sessions, remaining: 0 },
    currentProjects: projects,
    favorites: [],
    projects: { items: [], remaining: 0 },
    archived: { projects: [], sessions: [] }
  };
  const gtdTab = { buckets: [] };
  const notesTab = { folders: [] };

  const activeStatusSummary = {
    activeCount: 12, workingCount: 10, idleCount: 2, blockedCount: 0, errorCount: 0,
    attentionCount: 1, attentionSessionIds: ["sess-3"]
  };
  const baseState = {
    type: "state",
    activeTab: "sessions",
    sessionKindFilter: "all",
    collapseAll: false,
    activeStatus: { summary: activeStatusSummary },
    currentProjectFilter: { enabled: false, description: "" },
    capabilities: { herdrAvailable: true, codexIdePanelEnabled: false },
    mcpPromo: { visible: false },
    sessionsTab,
    gtdTab,
    notesTab
  };

  const fullStateBytes = Buffer.byteLength(
    JSON.stringify({ ...baseState, uiStrings, providerIcons, menuConfig })
  );
  const noStaticsBytes = Buffer.byteLength(JSON.stringify(baseState));

  const patchEntry = (session) => ({
    provider: session.provider,
    id: session.id,
    runtimeStatus: { source: "herdr", state: "idle", detail: "done", progress: undefined },
    label: session.label,
    description: session.description,
    tooltip: session.tooltip,
    ...(session.gtdStatusLabel ? { gtdStatusLabel: session.gtdStatusLabel } : {}),
    hasNote: session.hasNote,
    panelArchived: session.panelArchived,
    canHandoff: session.canHandoff
  });
  const patch1Bytes = Buffer.byteLength(JSON.stringify({
    type: "statusPatch",
    sessions: [patchEntry(sessions[0])]
  }));
  const patch10Bytes = Buffer.byteLength(JSON.stringify({
    type: "statusPatch",
    sessions: sessions.slice(0, 10).map(patchEntry)
  }));

  record("payload:sidebar", "full state (60 sessions + statics)",
    fullStateBytes.toLocaleString("en-US"), "bytes", "report");
  record("payload:sidebar", "statics share (uiStrings+icons+menu)",
    staticsBytes.toLocaleString("en-US"), "bytes", "report");
  record("payload:sidebar", "state, statics omitted",
    noStaticsBytes.toLocaleString("en-US"), "bytes", "report");
  record("payload:sidebar", "statusPatch (1 session)", patch1Bytes.toLocaleString("en-US"), "bytes", "report");
  record("payload:sidebar", "statusPatch (10 sessions)", patch10Bytes.toLocaleString("en-US"), "bytes", "report");
  record("payload:sidebar", "patch1 vs full reduction",
    (100 * (1 - patch1Bytes / fullStateBytes)).toFixed(1) + "%", "", "report");

  check("payload: statusPatch(1) < full/10", () => {
    assert.ok(patch1Bytes < fullStateBytes / 10,
      `patch ${patch1Bytes}B should be < 1/10 of full ${fullStateBytes}B`);
  });
  check("payload: statusPatch(10) < full/3", () => {
    assert.ok(patch10Bytes < fullStateBytes / 3,
      `10-session patch ${patch10Bytes}B should be < 1/3 of full ${fullStateBytes}B`);
  });
  check("payload: statics are a meaningful share of full state", () => {
    assert.ok(staticsBytes > fullStateBytes * 0.02,
      `statics ${staticsBytes}B unexpectedly tiny vs full ${fullStateBytes}B`);
  });
}

// ---------------------------------------------------------------------------
// Scenario 7 — SidebarWebviewProvider.postStatusPatch value-equality & clearing
// ---------------------------------------------------------------------------

async function runStatusPatchRegressionScenario() {
  const postedMessages = [];
  let currentRuntimeStatus = {
    source: "herdr",
    state: "working",
    detail: "running task",
    sourceMeta: { source: "herdr", kind: "live" }
  };
  let currentDescription = "2m ago";
  const sessionObj = {
    provider: "claude",
    id: "s-live-1",
    title: "Live Session",
    projectPath: "/tmp/proj-a",
    updatedAt: Date.now()
  };

  let fullStateCount = 0;
  const provider = Object.create(SidebarWebviewProvider.prototype);
  provider.view = {
    webview: {
      postMessage: async (msg) => {
        postedMessages.push(msg);
        return true;
      }
    },
    badge: undefined
  };
  provider.deps = {
    tree: {
      getSessionDisplayDetails: () => ({
        label: "Live Session",
        description: currentDescription,
        tooltip: "Live Session tooltip",
        gtdStatusLabel: undefined,
        hasNote: false,
        runtimeStatus: currentRuntimeStatus ? { ...currentRuntimeStatus } : undefined
      }),
      getProjectDisplayName: () => "proj-a"
    },
    statusService: {
      getSummary: () => ({
        needsInput: 0,
        error: 0,
        working: 1,
        done: 0,
        idle: 0,
        totalActive: 1,
        attentionCount: 0
      }),
      getProjectHighestState: () => undefined
    }
  };
  provider.initialStateSent = true;
  provider.lastActiveStatusJson = JSON.stringify(provider.deps.statusService.getSummary());
  provider.dirtyTabs = new Set();
  provider.tabDirtyGen = { sessions: 0, gtd: 0, notes: 0 };
  provider.sessionCache = new Map([["claude:s-live-1", sessionObj]]);
  provider.projectCache = new Map();
  provider.cachedSessionsTab = {
    recent: {
      items: [
        {
          provider: "claude",
          id: "s-live-1",
          label: "proj-a · Live Session",
          description: "2m ago",
          tooltip: "Live Session tooltip",
          hasNote: false,
          canHandoff: true,
          runtimeStatus: { source: "herdr", state: "working", detail: "running task" }
        }
      ],
      remaining: 0
    },
    currentProjects: [],
    favorites: [],
    projects: { items: [], remaining: 0 },
    archived: { projects: [], sessions: [], remaining: 0, totalCount: 0 }
  };
  provider.cachedGtdTab = { warnings: [], buckets: [] };
  provider.postState = async () => {
    fullStateCount += 1;
  };

  // 1) Identical runtimeStatus values (fresh object instance!) -> 0 IPC messages!
  await provider.postStatusPatch();
  check("statusPatch: value-equal runtimeStatus skips IPC", () => {
    assert.equal(postedMessages.length, 0, "fresh runtimeStatus object with equal fields must emit 0 IPC");
    assert.equal(fullStateCount, 0);
  });

  // 2) Actual runtimeStatus transition -> 1 lightweight statusPatch
  currentRuntimeStatus = { ...currentRuntimeStatus, state: "done", detail: "finished" };
  await provider.postStatusPatch();
  check("statusPatch: real runtime transition emits 1 patch", () => {
    assert.equal(postedMessages.length, 1);
    assert.equal(postedMessages[0].type, "statusPatch");
    assert.equal(postedMessages[0].sessions.length, 1);
    assert.equal(postedMessages[0].sessions[0].runtimeStatus.state, "done");
  });

  // 3) Clearing description to undefined -> falls back to full postState AND marks sessions+gtd dirty
  provider.dirtyTabs = new Set();
  currentDescription = undefined;
  await provider.postStatusPatch();
  check("statusPatch: clearing description falls back to full state and marks tabs dirty", () => {
    assert.equal(fullStateCount, 1, "clearing a nullable field must trigger full postState");
    assert.ok(provider.dirtyTabs.has("sessions"), "fallback must mark sessions tab dirty");
    assert.ok(provider.dirtyTabs.has("gtd"), "fallback must mark gtd tab dirty");
  });

  // 4) toggleProject / toggleGtdStatus / collapseAll must mark their tabs dirty
  provider.dirtyTabs = new Set();
  provider.deps.context = { workspaceState: { update: async () => undefined } };
  provider.expandedProjects = new Set();
  provider.collapsedCurrentParents = new Set();
  provider.expandedGtdStatuses = new Set();
  await provider.handleMessage({ type: "toggleProject", projectKey: "p1", expanded: true });
  const dirtyAfterProject = provider.dirtyTabs.has("sessions");
  provider.dirtyTabs = new Set();
  await provider.handleMessage({ type: "toggleGtdStatus", status: "next", expanded: true });
  const dirtyAfterGtd = provider.dirtyTabs.has("gtd");
  provider.dirtyTabs = new Set();
  await provider.handleMessage({ type: "collapseAll" });
  const dirtyAfterCollapse = provider.dirtyTabs.has("sessions") && provider.dirtyTabs.has("gtd");
  check("sidebar: toggleProject/toggleGtdStatus/collapseAll mark tabs dirty", () => {
    assert.ok(dirtyAfterProject, "toggleProject must mark sessions tab dirty");
    assert.ok(dirtyAfterGtd, "toggleGtdStatus must mark gtd tab dirty");
    assert.ok(dirtyAfterCollapse, "collapseAll must mark sessions and gtd tabs dirty");
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log(`[ext-perf-bench] extension root: ${EXT_ROOT}`);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "arp-ext-perf-"));
  try {
    runStatusServiceScenario(tmpRoot);
    runPathCacheScenario(tmpRoot);
    runMcpDetectScenario();
    await runMenuContextScenario();
    await runHcClientScenario(tmpRoot);
    runPayloadScenario();
    await runStatusPatchRegressionScenario();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.table(results.map((row) => ({
    scenario: row.scenario,
    metric: row.metric,
    value: row.value,
    unit: row.unit,
    gate: row.assertion
  })));

  if (failures.length > 0) {
    console.error(`\n[ext-perf-bench] FAILED (${failures.length}):`);
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log(`\n[ext-perf-bench] all ${results.filter((r) => r.assertion === "hard").length} assertions passed`);
  }
}

main().catch((error) => {
  console.error("[ext-perf-bench] crashed:", error);
  process.exitCode = 1;
});
