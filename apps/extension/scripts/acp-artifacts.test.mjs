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
