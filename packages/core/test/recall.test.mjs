import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

const core = await import("../dist/index.js");
const {
  ensureSearchIndexSchema,
  extractUniqueCjkBigrams,
  querySessionRecall,
  MAX_CJK_BODY_BIGRAMS,
  MAX_CJK_META_BIGRAMS
} = core;

function insertDoc(dbPath, { provider, id, title, body, updatedAtMs }) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      `INSERT INTO search_docs (
         doc_type, doc_key, provider, acp_provider, item_id, title, summary,
         project_path, body, body_len, cjk_meta, cjk_body, turn_count,
         created_at_ms, updated_at_ms, archived, panel_archived
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      "session",
      `session:${provider}:${id}`,
      provider,
      "",
      id,
      title,
      title,
      "/demo/proj",
      body,
      body.length,
      extractUniqueCjkBigrams(title, MAX_CJK_META_BIGRAMS),
      extractUniqueCjkBigrams(body, MAX_CJK_BODY_BIGRAMS),
      2,
      updatedAtMs,
      updatedAtMs,
      0,
      0
    );
  } finally {
    db.close();
  }
}

test("querySessionRecall asOfMs excludes documents updated after the cutoff", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arp-recall-asof-"));
  const dbPath = path.join(tmp, "search_index.db");
  try {
    await ensureSearchIndexSchema(dbPath);
    const oldMs = Date.UTC(2026, 0, 1);
    const newMs = Date.UTC(2026, 5, 1);
    insertDoc(dbPath, {
      provider: "claude",
      id: "old-doc",
      title: "ZEBRA_ASOF_TOKEN old session",
      body: "ZEBRA_ASOF_TOKEN details",
      updatedAtMs: oldMs
    });
    insertDoc(dbPath, {
      provider: "claude",
      id: "new-doc",
      title: "ZEBRA_ASOF_TOKEN new session",
      body: "ZEBRA_ASOF_TOKEN details",
      updatedAtMs: newMs
    });

    const terms = ["ZEBRA_ASOF_TOKEN"];
    const before = querySessionRecall({ indexDbPath: dbPath, terms, limit: 5, asOfMs: oldMs });
    assert.deepEqual(
      before?.hits.map((h) => h.id),
      ["old-doc"],
      "asOfMs must exclude the newer document"
    );

    const after = querySessionRecall({ indexDbPath: dbPath, terms, limit: 5, asOfMs: newMs });
    assert.deepEqual(
      after?.hits.map((h) => h.id).sort(),
      ["new-doc", "old-doc"],
      "asOfMs at the newer timestamp includes both documents"
    );

    const noCutoff = querySessionRecall({ indexDbPath: dbPath, terms, limit: 5 });
    assert.deepEqual(
      noCutoff?.hits.map((h) => h.id).sort(),
      ["new-doc", "old-doc"],
      "omitting asOfMs is a no-op"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("querySessionRecall options tune df gate and entity gate", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arp-recall-options-"));
  const dbPath = path.join(tmp, "search_index.db");
  try {
    await ensureSearchIndexSchema(dbPath);
    const ts = Date.UTC(2026, 0, 1);
    insertDoc(dbPath, {
      provider: "claude",
      id: "df-1",
      title: "OPTDF_TOKEN first",
      body: "OPTDF_TOKEN details",
      updatedAtMs: ts
    });
    insertDoc(dbPath, {
      provider: "claude",
      id: "df-2",
      title: "OPTDF_TOKEN second",
      body: "OPTDF_TOKEN details",
      updatedAtMs: ts + 1000
    });
    insertDoc(dbPath, {
      provider: "claude",
      id: "ent-1",
      title: "TMS-91234 ticket",
      body: "TMS-91234 details",
      updatedAtMs: ts
    });

    const dfDefault = querySessionRecall({ indexDbPath: dbPath, terms: ["OPTDF_TOKEN"], limit: 5 });
    assert.equal(dfDefault?.acceptedTerms.length, 1, "default rareMaxDf accepts df=2");
    assert.equal(dfDefault?.hits.length, 2);

    const dfTight = querySessionRecall({
      indexDbPath: dbPath,
      terms: ["OPTDF_TOKEN"],
      limit: 5,
      options: { rareMaxDf: 1 }
    });
    assert.equal(dfTight?.acceptedTerms.length, 0, "rareMaxDf=1 rejects df=2");
    assert.equal(dfTight?.hits.length, 0);

    const entityDefault = querySessionRecall({
      indexDbPath: dbPath,
      terms: [{ term: "TMS-91234", isEntity: true }],
      limit: 5
    });
    assert.deepEqual(
      entityDefault?.hits.map((h) => h.id),
      ["ent-1"],
      "entity bypass keeps a single entity term"
    );

    const entityDisabled = querySessionRecall({
      indexDbPath: dbPath,
      terms: [{ term: "TMS-91234", isEntity: true }],
      limit: 5,
      options: { disableEntityGate: true }
    });
    assert.equal(entityDisabled?.hits.length, 0, "disableEntityGate drops single-entity hits");

    const withDefaults = querySessionRecall({
      indexDbPath: dbPath,
      terms: ["OPTDF_TOKEN"],
      limit: 5,
      options: {}
    });
    assert.deepEqual(withDefaults, dfDefault, "empty options match default behavior");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
