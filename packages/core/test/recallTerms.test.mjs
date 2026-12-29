import assert from "node:assert/strict";
import test from "node:test";
import {
  extractRecallTerms,
  isRecallEntityTerm
} from "../dist/search/recallTerms.js";

test("extractRecallTerms recovers Chinese technical compounds without cross-word bigrams", () => {
  const terms = extractRecallTerms("弹窗间距调小了页面暗黑优化数据库");
  const values = terms.map((entry) => entry.term);
  for (const expected of ["弹窗", "间距", "调小", "页面", "暗黑", "优化", "数据库"]) {
    assert.ok(values.includes(expected), `missing ${expected} in ${JSON.stringify(values)}`);
  }
  assert.equal(values.includes("距调"), false, "must not generate cross-word bigram");
  assert.equal(values.includes("窗间"), false, "must not generate cross-word bigram");

  const split = extractRecallTerms("间距调小").map((entry) => entry.term);
  assert.deepEqual(split.sort(), ["调小", "间距"]);

  const workbench = extractRecallTerms("工作台页面完善").map((entry) => entry.term);
  assert.deepEqual(new Set(workbench), new Set(["工作台", "页面", "完善"]));
  assert.equal(workbench.includes("台页面"), false, "single run must absorb into preceding 2-char word first");
});

test("extractRecallTerms keeps ASCII identifiers whole and marks entities", () => {
  const terms = extractRecallTerms("TMS-81510 MINIMAX_DATA_DIR renderTabGroups");
  const byTerm = new Map(terms.map((entry) => [entry.term, entry]));
  for (const identifier of ["TMS-81510", "MINIMAX_DATA_DIR", "renderTabGroups"]) {
    assert.equal(byTerm.get(identifier)?.isEntity, true, `${identifier} should be an entity`);
  }
  assert.equal(byTerm.has("TMS"), false, "separated identifier must not be split");
  assert.equal(byTerm.has("MINIMAX"), false, "separated identifier must not be split");
});

test("extractRecallTerms preserves mixed terms instead of silently dropping them", () => {
  const terms = extractRecallTerms("看看 A股 大盘 和 C端 页面");
  const byTerm = new Map(terms.map((entry) => [entry.term, entry]));
  assert.ok(byTerm.has("A股"), "A股 must be kept as a mixed term");
  assert.ok(byTerm.has("C端"), "C端 must be kept as a mixed term");
  assert.equal(byTerm.get("A股")?.isEntity, false);
});

test("extractRecallTerms strips recall phrases, URLs, and fence markers but keeps content words", () => {
  const cued = extractRecallTerms("之前聊过弹窗逻辑优化，后来怎么处理的").map((entry) => entry.term);
  assert.ok(cued.includes("弹窗"));
  assert.ok(cued.includes("逻辑"));
  assert.ok(cued.includes("优化"));
  for (const removed of ["之前", "后来", "怎么", "处理", "的"]) {
    assert.equal(cued.includes(removed), false, `${removed} should be removed as recall boilerplate`);
  }

  for (const kept of ["更新", "处理", "检查", "审查", "修复", "切换", "会话", "前端", "开工", "优化"]) {
    const preserved = extractRecallTerms(kept).map((entry) => entry.term);
    assert.ok(preserved.includes(kept), `${kept} must not be treated as a broad stopword`);
  }

  const urlPrompt = extractRecallTerms("https://example.com/foo 弹窗").map((entry) => entry.term);
  assert.equal(urlPrompt.includes("https://example.com/foo"), false);
  assert.ok(urlPrompt.includes("弹窗"));

  const fenced = extractRecallTerms("```ts\nconst fooBar = readFileSync(path)\n```").map(
    (entry) => entry.term
  );
  assert.ok(fenced.includes("readFileSync"), "code identifiers must be kept");
  assert.ok(fenced.includes("fooBar"));
  assert.equal(fenced.includes("const"), false, "code keywords should be filtered");
  assert.equal(fenced.includes("ts"), false, "fence language tag should be stripped");

  const dotMethods = extractRecallTerms(
    "```ts\nreturn items.map((item) => item.trim());\n```"
  ).map((entry) => entry.term);
  assert.equal(dotMethods.includes("items.map"), false, "common dotted JS method should be filtered");
  assert.equal(dotMethods.includes("item.trim"), false, "common dotted JS method should be filtered");
  assert.ok(
    extractRecallTerms("check config.panelHome").some((entry) => entry.term === "config.panelHome" && entry.isEntity),
    "non-common dotted identifier should still be kept as an entity"
  );
});

test("isRecallEntityTerm classifies identifiers, camelCase, caps, and ordinary words", () => {
  for (const entity of [
    "TMS-81510",
    "MINIMAX_DATA_DIR",
    "renderTabGroups",
    "FooBar",
    "README",
    "v2Api",
    "81510",
    "agent-resume-hook.cjs",
    "src/app.ts",
    "settings.json",
    "config.panelHome"
  ]) {
    assert.equal(isRecallEntityTerm(entity), true, `${entity} should be an entity`);
  }
  for (const ordinary of [
    "Agent",
    "Jira",
    "update",
    "looks",
    "good",
    "2026",
    "api",
    "TMS",
    "items.map",
    "item.trim",
    "arr.filter",
    "console.log"
  ]) {
    assert.equal(isRecallEntityTerm(ordinary), false, `${ordinary} should not be an entity`);
  }
});

test("extractRecallTerms prioritizes entities and caps results at eight terms", () => {
  const terms = extractRecallTerms(
    "工作台页面完善 登录 页面 添加 暗黑 模式 票据处理 MINIMAX_DATA_DIR TMS-81510 renderTabGroups"
  );
  assert.equal(terms.length <= 8, true);
  assert.equal(terms[0]?.isEntity, true);
  assert.equal(terms[1]?.isEntity, true);
});
