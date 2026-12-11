import assert from "node:assert/strict";
import test from "node:test";
import {
  buildReportSystemPrompt,
  normalizeReportFormatConfig,
  REPORT_FORMAT_TEMPLATES,
  resolveReportFormatInstructions
} from "../out/report/reportFormat.js";

test("normalizeReportFormatConfig falls back to default for missing or invalid preset", () => {
  assert.deepEqual(normalizeReportFormatConfig(), { preset: "default", customFormat: "" });
  assert.deepEqual(normalizeReportFormatConfig(null), { preset: "default", customFormat: "" });
  assert.deepEqual(normalizeReportFormatConfig({ preset: "unknown", customFormat: "  abc  " }), {
    preset: "default",
    customFormat: "abc"
  });
});

test("normalizeReportFormatConfig preserves valid presets and caps long customFormat", () => {
  assert.deepEqual(normalizeReportFormatConfig({ preset: "concise", customFormat: "  hi\nthere  " }), {
    preset: "concise",
    customFormat: "hi\nthere"
  });
  const longText = "x".repeat(9000);
  const normalized = normalizeReportFormatConfig({ preset: "custom", customFormat: longText });
  assert.equal(normalized.preset, "custom");
  assert.equal(normalized.customFormat.length, 8000);
});

test("resolveReportFormatInstructions returns built-in templates or custom text", () => {
  assert.equal(
    resolveReportFormatInstructions({ preset: "default", customFormat: "" }),
    REPORT_FORMAT_TEMPLATES.default
  );
  assert.equal(
    resolveReportFormatInstructions({ preset: "concise", customFormat: "" }),
    REPORT_FORMAT_TEMPLATES.concise
  );
  assert.equal(
    resolveReportFormatInstructions({ preset: "detailed", customFormat: "" }),
    REPORT_FORMAT_TEMPLATES.detailed
  );
  assert.equal(
    resolveReportFormatInstructions({ preset: "executive", customFormat: "" }),
    REPORT_FORMAT_TEMPLATES.executive
  );
  assert.equal(
    resolveReportFormatInstructions({ preset: "custom", customFormat: "## Today\n- Item" }),
    "## Today\n- Item"
  );
  // Empty custom format falls back to default template
  assert.equal(
    resolveReportFormatInstructions({ preset: "custom", customFormat: "   " }),
    REPORT_FORMAT_TEMPLATES.default
  );
});

test("buildReportSystemPrompt injects period label, custom format, grounding rules, and language directive", () => {
  const daily = buildReportSystemPrompt("day", "Write in Chinese.", {
    preset: "custom",
    customFormat: "## 今日完成\n## 明日计划"
  });
  assert.match(daily, /Markdown daily work report/);
  assert.match(daily, /Follow this user-defined output format and structure strictly:/);
  assert.match(daily, /## 今日完成/);
  assert.match(daily, /Do not invent work that is not in the input\./);
  assert.match(daily, /Treat archived sessions as completed or filed-away work/);
  assert.match(daily, /Write in Chinese\./);

  const weekly = buildReportSystemPrompt("week", "Write in English.", {
    preset: "executive",
    customFormat: ""
  });
  assert.match(weekly, /Markdown weekly work report/);
  assert.doesNotMatch(weekly, /Follow this user-defined output format/);
  assert.match(weekly, /Workstream Progress/);

  const monthly = buildReportSystemPrompt("month", "Write in Japanese.");
  assert.match(monthly, /Markdown monthly work report/);
  assert.match(monthly, /Write in Japanese\./);
});
