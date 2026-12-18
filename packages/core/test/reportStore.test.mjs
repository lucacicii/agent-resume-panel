import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  calendarCells,
  dayKeyFromDate,
  digestIndex,
  ensureExtensionCatalogSchema,
  entryIdForPeriod,
  getReportEntry,
  isFuturePeriod,
  legacyDesktopDbPath,
  listReportEntriesInRange,
  listReportEntryIdsInRange,
  listSessionDayKeysInRange,
  listSessionsInRange,
  paddedMonthRange,
  rangeForPeriod,
  runSqlite,
  upsertReportEntry
} from "../dist/index.js";

test("calendar helpers compute ranges, 42 cells, future flags, and digest index", () => {
  const cells = calendarCells(2026, 11);
  assert.equal(cells.length, 42);
  const range = rangeForPeriod("day", "2026-12-08");
  assert.ok(range && range.toMs - range.fromMs === 86_400_000);
  const weekRange = rangeForPeriod("week", "2026-W50");
  assert.ok(weekRange && weekRange.toMs - weekRange.fromMs === 7 * 86_400_000);
  const monthRange = rangeForPeriod("month", "2026-12");
  assert.ok(monthRange && monthRange.toMs > monthRange.fromMs);
  const padded = paddedMonthRange(2026, 11);
  assert.ok(padded.fromMs < monthRange.fromMs && padded.toMs > monthRange.toMs);

  const now = new Date(2026, 11, 8, 12, 0, 0);
  assert.equal(isFuturePeriod("day", "2026-12-09", now), true);
  assert.equal(isFuturePeriod("day", dayKeyFromDate(now), now), false);

  const idx = digestIndex([
    {
      id: entryIdForPeriod("day", "2026-12-08"),
      level: "daily",
      periodStartMs: range.fromMs,
      periodEndMs: range.toMs,
      title: "2026-12-08",
      content: "# Daily",
      createdAtMs: 100
    }
  ]);
  assert.equal(idx.get("daily:2026-12-08")?.content, "# Daily");
});

test("report store upserts in catalog.db and merges non-conflicting legacy desktop.db entries", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "arp-report-store-"));
  try {
    const catalogDb = path.join(tempDir, "catalog.db");
    const legacyDb = path.join(tempDir, "desktop.db");
    const day8 = rangeForPeriod("day", "2026-12-08");
    const day7 = rangeForPeriod("day", "2026-12-07");

    await runSqlite(
      legacyDb,
      `
      CREATE TABLE report_entries (
        id TEXT PRIMARY KEY,
        level TEXT NOT NULL,
        period_start_ms INTEGER NOT NULL,
        period_end_ms INTEGER NOT NULL,
        title TEXT,
        content TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      INSERT INTO report_entries VALUES ('daily:2026-12-07', 'daily', ${day7.fromMs}, ${day7.toMs}, 'Legacy 7', '# Legacy 7', 100);
      INSERT INTO report_entries VALUES ('daily:2026-12-08', 'daily', ${day8.fromMs}, ${day8.toMs}, 'Legacy 8', '# Legacy 8', 100);
      `
    );

    await upsertReportEntry(catalogDb, {
      id: "daily:2026-12-08",
      level: "daily",
      periodStartMs: day8.fromMs,
      periodEndMs: day8.toMs,
      title: "New 8",
      content: "# New 8",
      createdAtMs: 200
    });

    const list = await listReportEntriesInRange(catalogDb, day7.fromMs, day8.toMs, {
      legacyDesktopDbPath: legacyDb
    });
    assert.equal(list.length, 2);
    assert.equal(list.find((e) => e.id === "daily:2026-12-08")?.content, "# New 8");
    assert.equal(list.find((e) => e.id === "daily:2026-12-07")?.content, "# Legacy 7");

    const fromLegacy = await getReportEntry(catalogDb, "daily:2026-12-07", legacyDb);
    assert.equal(fromLegacy?.content, "# Legacy 7");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
const HOUR = 3_600_000;

test("report session queries include active and archived sessions newest-first", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "arp-report-sessions-"));
  try {
    const catalogDb = path.join(tempDir, "catalog.db");
    const dayA = new Date(2026, 10, 2, 10, 0, 0).getTime();
    const dayB = new Date(2026, 10, 4, 10, 0, 0).getTime();
    const dayC = new Date(2026, 10, 5, 10, 0, 0).getTime();
    const fromMs = dayA - HOUR;
    const toMs = dayC + HOUR;

    await ensureExtensionCatalogSchema(catalogDb);
    await runSqlite(
      catalogDb,
      `
      INSERT INTO projects (project_id, portable_key, hidden, updated_at_ms) VALUES
        ('p1', 'pk1', 0, 0),
        ('p2', 'pk2', 1, 0);
      INSERT INTO sessions (
        provider, agent_session_id, title, project_path, updated_at_ms, archived, hidden,
        model, message_count, session_summary, project_id, panel_archived_at_ms
      ) VALUES
        ('claude', 's-older', 'Older', '/p', ${dayA}, 0, 0, 'opus', 12, 'summary', 'p1', NULL),
        ('claude', 's-newer', 'Newer', '/p', ${dayA + HOUR}, 0, 0, NULL, NULL, NULL, 'p1', NULL),
        ('omp', 's-unlinked', 'Unlinked', '/p', ${dayA + 2 * HOUR}, 0, 0, NULL, NULL, NULL, NULL, NULL),
        ('claude', 's-archived', 'Archived', '/p', ${dayA + 3 * HOUR}, 1, 0, NULL, NULL, NULL, 'p1', NULL),
        ('claude', 's-panel-archived', 'PanelArchived', '/p', ${dayA + 4 * HOUR}, 0, 1, NULL, NULL, NULL, 'p1', 1),
        ('claude', 's-hidden-project', 'HiddenProject', '/p', ${dayA + 5 * HOUR}, 0, 0, NULL, NULL, NULL, 'p2', NULL),
        ('claude', 's-archived-only-day', 'ArchivedOnlyDay', '/p', ${dayB}, 0, 1, NULL, NULL, NULL, 'p1', 2),
        ('omp', 's-other-day', 'Other', '/p', ${dayC}, 0, 0, NULL, NULL, NULL, 'p1', NULL),
        ('claude', 's-before', 'Before', '/p', ${dayA - 3 * HOUR}, 0, 0, NULL, NULL, NULL, 'p1', NULL),
        ('claude', 's-after', 'After', '/p', ${dayC + 3 * HOUR}, 0, 0, NULL, NULL, NULL, 'p1', NULL);
      UPDATE sessions SET user_title = '  Renamed  ' WHERE agent_session_id = 's-newer';
      `
    );

    const sessions = await listSessionsInRange(catalogDb, fromMs, toMs);
    assert.deepEqual(
      sessions.map((session) => session.id),
      [
        "s-other-day",
        "s-archived-only-day",
        "s-hidden-project",
        "s-panel-archived",
        "s-archived",
        "s-unlinked",
        "s-newer",
        "s-older"
      ]
    );
    assert.deepEqual(sessions[7], {
      provider: "claude",
      id: "s-older",
      title: "Older",
      projectPath: "/p",
      updatedAt: dayA
    });
    assert.equal(sessions[6].title, "Renamed");
    assert.equal(sessions[4].archived, true);
    assert.equal(sessions[4].panelArchived, undefined);
    assert.equal(sessions[3].panelArchived, true);
    assert.equal(sessions[3].panelArchivedAtMs, 1);
    assert.equal(sessions[2].panelArchived, true);
    assert.deepEqual(
      (await listSessionsInRange(catalogDb, fromMs, toMs, 2)).map((session) => session.id),
      ["s-other-day", "s-archived-only-day"]
    );

    assert.deepEqual(
      [...(await listSessionDayKeysInRange(catalogDb, fromMs, toMs))].sort(),
      [
        dayKeyFromDate(new Date(dayA)),
        dayKeyFromDate(new Date(dayB)),
        dayKeyFromDate(new Date(dayC))
      ].sort()
    );

    const missingDb = path.join(tempDir, "missing.db");
    assert.deepEqual(await listSessionsInRange(missingDb, fromMs, toMs), []);
    assert.deepEqual(await listSessionDayKeysInRange(missingDb, fromMs, toMs), []);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("report entry ids mirror the full listing, including legacy-only entries", async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "arp-report-entry-ids-"));
  try {
    const catalogDb = path.join(tempDir, "catalog.db");
    const legacyDb = legacyDesktopDbPath(tempDir);
    const day3 = rangeForPeriod("day", "2026-11-03");
    const day4 = rangeForPeriod("day", "2026-11-04");
    const week45 = rangeForPeriod("week", "2026-W45");
    const legacyOnly = {
      id: "daily:2026-11-03",
      level: "daily",
      periodStartMs: day3.fromMs,
      periodEndMs: day3.toMs,
      title: "Legacy 3",
      content: "# Legacy 3",
      createdAtMs: 100
    };
    const stale = {
      id: "daily:2026-11-04",
      level: "daily",
      periodStartMs: day4.fromMs,
      periodEndMs: day4.toMs,
      title: "Stale 4",
      content: "# Stale 4",
      createdAtMs: 100
    };
    const fresh = { ...stale, title: "New 4", content: "# New 4", createdAtMs: 200 };
    const weekly = {
      id: "weekly:2026-W45",
      level: "weekly",
      periodStartMs: week45.fromMs,
      periodEndMs: week45.toMs,
      title: "Week 45",
      content: "# Week 45",
      createdAtMs: 300
    };

    await mkdir(path.dirname(legacyDb), { recursive: true });
    await upsertReportEntry(legacyDb, legacyOnly);
    await upsertReportEntry(legacyDb, stale);
    await upsertReportEntry(catalogDb, fresh);
    await upsertReportEntry(catalogDb, weekly);

    const fromMs = day3.fromMs;
    const toMs = week45.toMs;
    const options = { legacyDesktopDbPath: legacyDb };

    const full = await listReportEntriesInRange(catalogDb, fromMs, toMs, options);
    const ids = await listReportEntryIdsInRange(catalogDb, fromMs, toMs, options);
    assert.deepEqual(ids, full.map((entry) => entry.id));
    assert.deepEqual(
      [...ids].sort(),
      ["daily:2026-11-03", "daily:2026-11-04", "weekly:2026-W45"]
    );
    assert.equal(full.find((entry) => entry.id === "daily:2026-11-04")?.content, "# New 4");
    assert.deepEqual(await listReportEntryIdsInRange(catalogDb, fromMs, toMs), [
      "daily:2026-11-04",
      "weekly:2026-W45"
    ]);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("ISO week labels ignore daylight saving shifts of local midnights", () => {
  const distUrl = new URL("../dist/index.js", import.meta.url).href;
  const probe = `
    const { calendarCells } = await import(${JSON.stringify(distUrl)});
    const weekOf = (year, monthIndex, key) =>
      calendarCells(year, monthIndex).find((cell) => cell.key === key).week;
    console.log(JSON.stringify({
      oct3: weekOf(2027, 9, "2027-10-03"),
      oct10: weekOf(2027, 9, "2027-10-10"),
      oct11: weekOf(2027, 9, "2027-10-11"),
      jan1: weekOf(2026, 11, "2027-01-01"),
      jan4: weekOf(2026, 11, "2027-01-04")
    }));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", probe], {
    encoding: "utf8",
    env: { ...process.env, TZ: "Australia/Sydney" },
    stdio: ["ignore", "pipe", "ignore"]
  });
  assert.deepEqual(JSON.parse(out.trim().split("\n").pop()), {
    oct3: "2027-W39",
    oct10: "2027-W40",
    oct11: "2027-W41",
    jan1: "2026-W53",
    jan4: "2027-W01"
  });
});
