import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const artifactsSource = fs.readFileSync(
  path.join(scriptDir, "..", "media", "acpArtifacts.js"),
  "utf8"
);

function loadArtifactsModule() {
  const sandbox = {
    globalThis: {},
    console
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(artifactsSource, sandbox, { filename: "acpArtifacts.js" });
  return sandbox.AcpArtifacts;
}

const AcpArtifacts = loadArtifactsModule();

describe("AcpArtifacts.detectArtifactType", () => {
  it("detects mermaid, svg, xml-wrapped svg, and chart/chartjs blocks", () => {
    assert.equal(AcpArtifacts.detectArtifactType("mermaid", "graph TD\nA-->B"), "mermaid");
    assert.equal(AcpArtifacts.detectArtifactType("MERMAID", "sequenceDiagram\nA->>B: hi"), "mermaid");
    assert.equal(AcpArtifacts.detectArtifactType("svg", "<svg viewBox='0 0 10 10'></svg>"), "svg");
    assert.equal(AcpArtifacts.detectArtifactType("xml", "  <svg width='10' height='10'></svg>  "), "svg");
    assert.equal(AcpArtifacts.detectArtifactType("html", "<svg></svg>"), "svg");
    assert.equal(AcpArtifacts.detectArtifactType("chart", '{"type":"bar","data":{}}'), "chart");
    assert.equal(AcpArtifacts.detectArtifactType("chartjs", '{"type":"line","data":{}}'), "chart");
    assert.equal(AcpArtifacts.detectArtifactType("markdown", "# Report\n\n| A | B |\n|---|---|\n| 1 | 2 |"), "markdown");
    assert.equal(AcpArtifacts.detectArtifactType("md", "Hello **world**"), "markdown");
    assert.equal(AcpArtifacts.detectArtifactType("csv", "a,b\n1,2"), "table");
    assert.equal(AcpArtifacts.detectArtifactType("tsv", "a\tb\n1\t2"), "table");
  });

  it("ignores non-artifact languages and empty code", () => {
    assert.equal(AcpArtifacts.detectArtifactType("ts", "const x = 1;"), null);
    assert.equal(AcpArtifacts.detectArtifactType("json", '{"a":1}'), null);
    assert.equal(AcpArtifacts.detectArtifactType("xml", "<div>not svg</div>"), null);
    assert.equal(AcpArtifacts.detectArtifactType("mermaid", "   "), null);
  });
});

describe("AcpArtifacts.extractArtifactTitle", () => {
  it("extracts titles for svg, mermaid, and chart", () => {
    assert.equal(
      AcpArtifacts.extractArtifactTitle("svg", "<svg><title>System Architecture</title></svg>"),
      "System Architecture"
    );
    assert.equal(
      AcpArtifacts.extractArtifactTitle("mermaid", "sequenceDiagram\n  title Auth Flow\n  A->>B: token"),
      "Auth Flow"
    );
    assert.equal(
      AcpArtifacts.extractArtifactTitle("mermaid", "graph TD\n  A-->B"),
      "Mermaid · graph"
    );
    assert.equal(
      AcpArtifacts.extractArtifactTitle(
        "chart",
        JSON.stringify({
          type: "bar",
          data: { labels: ["A"], datasets: [{ data: [1] }] },
          options: { plugins: { title: { text: "Monthly Revenue" } } }
        })
      ),
      "Monthly Revenue"
    );
    assert.equal(
      AcpArtifacts.extractArtifactTitle("markdown", "# Q4 Summary\n\nSome text"),
      "Q4 Summary"
    );
    assert.equal(
      AcpArtifacts.extractArtifactTitle("markdown", "No heading here"),
      "Markdown"
    );
    assert.equal(
      AcpArtifacts.extractArtifactTitle("table", "", undefined, { headers: ["Name", "Score", "Rank", "Extra"], rows: [] }),
      "Name · Score · Rank"
    );
    assert.equal(
      AcpArtifacts.extractArtifactTitle("table", ""),
      "Table"
    );
  });
});

describe("AcpArtifacts table parsing and serialization", () => {
  it("parses RFC-4180 CSV with quotes, escaped quotes, embedded commas, and CRLF", () => {
    const csv = 'Name,Role,Note\r\n"Alice, A.",Engineer,"Says ""hi"""\r\nBob,PM,Simple\r\n';
    const parsed = JSON.parse(JSON.stringify(AcpArtifacts.parseDelimitedTable(csv, ",")));
    assert.deepEqual(parsed.headers, ["Name", "Role", "Note"]);
    assert.deepEqual(parsed.rows, [
      ["Alice, A.", "Engineer", 'Says "hi"'],
      ["Bob", "PM", "Simple"]
    ]);
  });

  it("parses TSV with tab delimiter and pads short rows", () => {
    const tsv = "Col1\tCol2\tCol3\nA\tB\n";
    const parsed = JSON.parse(JSON.stringify(AcpArtifacts.parseDelimitedTable(tsv, "\t")));
    assert.deepEqual(parsed.headers, ["Col1", "Col2", "Col3"]);
    assert.deepEqual(parsed.rows, [["A", "B", ""]]);
  });

  it("serializes tables to CSV and Markdown with proper escaping and alignment", () => {
    const headers = ["Item", "Price", "Note"];
    const rows = [['Widget, "XL"', "100", "a | b\nline2"]];
    const csv = AcpArtifacts.serializeTableToCsv(headers, rows);
    assert.equal(csv, 'Item,Price,Note\n"Widget, ""XL""",100,"a | b\nline2"');

    const md = AcpArtifacts.serializeTableToMarkdown(headers, rows, ["left", "right", "center"]);
    assert.equal(
      md,
      '| Item | Price | Note |\n| :--- | ---: | :---: |\n| Widget, "XL" | 100 | a \\| b<br>line2 |'
    );
  });
});

describe("AcpArtifacts.parseAndSanitizeChartConfig", () => {
  it("accepts valid chart configs and strips prototype-pollution keys", () => {
    const raw = '{"type":"bar","data":{"labels":["Q1"],"datasets":[{"data":[10]}]},"__proto__":{"polluted":true}}';
    const res = AcpArtifacts.parseAndSanitizeChartConfig(raw);
    assert.equal(res.ok, true);
    assert.equal(res.config.type, "bar");
    assert.equal(Object.prototype.hasOwnProperty.call(res.config, "__proto__"), false);
    assert.equal(({}).polluted, undefined);
  });

  it("rejects invalid JSON, unsupported chart types, and missing data", () => {
    assert.equal(AcpArtifacts.parseAndSanitizeChartConfig("{bad json").ok, false);
    assert.equal(AcpArtifacts.parseAndSanitizeChartConfig('{"type":"unknown","data":{}}').ok, false);
    assert.equal(AcpArtifacts.parseAndSanitizeChartConfig('{"type":"bar"}').ok, false);
    assert.equal(AcpArtifacts.parseAndSanitizeChartConfig("[1,2,3]").ok, false);
  });
});

describe("AcpArtifacts.clearMessageArtifacts", () => {
  it("handles unknown and empty messageIds safely without DOM", () => {
    assert.doesNotThrow(() => AcpArtifacts.clearMessageArtifacts(""));
    assert.doesNotThrow(() => AcpArtifacts.clearMessageArtifacts("msg-unknown"));
  });
});
