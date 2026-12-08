import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  calendarCells,
  dayKeyFromDate,
  digestIndex,
  entryIdForPeriod,
  getReportEntry,
  isFuturePeriod,
  listReportEntriesInRange,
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
