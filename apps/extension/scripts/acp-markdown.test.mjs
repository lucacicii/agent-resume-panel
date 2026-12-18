import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.join(scriptDir, "..");
const markedSource = fs.readFileSync(
  path.join(extRoot, "node_modules", "marked", "lib", "marked.umd.js"),
  "utf8"
);
const acpMarkdownSource = fs.readFileSync(
  path.join(extRoot, "media", "acpMarkdown.js"),
  "utf8"
);

function loadMarkdownModule() {
  const sandbox = {
    globalThis: {},
    console,
    DOMPurify: {
      addHook() {},
      sanitize(html) {
        return html;
      }
    }
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(markedSource, sandbox, { filename: "marked.umd.js" });
  vm.runInNewContext(acpMarkdownSource, sandbox, { filename: "acpMarkdown.js" });
  return sandbox.AcpMarkdown;
}

const AcpMarkdown = loadMarkdownModule();

describe("AcpMarkdown.renderMarkdown", () => {
  it("renders GFM tables with column alignment, task lists, strikethrough, kbd, and details", () => {
    const md = [
      "| Left | Center | Right |",
      "| :--- | :---: | ---: |",
      "| a | b | 1 |",
      "",
      "- [x] Done",
      "- [ ] Todo",
      "",
      "~~old~~ <kbd>Cmd</kbd> <details><summary>More</summary>Hidden</details>"
    ].join("\n");

    const html = AcpMarkdown.renderMarkdown(md);
    assert.ok(html.includes("<table>"));
    assert.ok(html.includes('align="left"'));
    assert.ok(html.includes('align="center"'));
    assert.ok(html.includes('align="right"'));
    assert.ok(html.includes('type="checkbox"'));
    assert.ok(html.includes("<del>old</del>"));
    assert.ok(html.includes("<kbd>Cmd</kbd>"));
    assert.ok(html.includes("<details><summary>More</summary>Hidden</details>"));
  });

  it("tokenizes block and inline LaTeX math into KaTeX placeholder elements", () => {
    const md = [
      "Inline $E = mc^2$ and \\(a^2 + b^2\\).",
      "",
      "$$",
      "\\int_0^1 x^2 dx",
      "$$",
      "",
      "\\[",
      "\\sum_{i=1}^n i",
      "\\]"
    ].join("\n");

    const html = AcpMarkdown.renderMarkdown(md);
    assert.ok(html.includes('class="acp-math-inline" data-tex="E = mc^2"'));
    assert.ok(html.includes('class="acp-math-inline" data-tex="a^2 + b^2"'));
    assert.ok(html.includes('class="acp-math-block" data-tex="\\int_0^1 x^2 dx"'));
    assert.ok(html.includes('class="acp-math-block" data-tex="\\sum_{i=1}^n i"'));
  });

  it("does not treat currency or code spans/blocks as math", () => {
    const md = [
      "The price is $5 and $10 total.",
      "",
      "Inline code `$x + y$` stays code.",
      "",
      "```js",
      "const cost = `$100` + `$$not_math$$`;",
      "```"
    ].join("\n");

    const html = AcpMarkdown.renderMarkdown(md);
    assert.equal(html.includes("acp-math-inline"), false);
    assert.equal(html.includes("acp-math-block"), false);
    assert.ok(html.includes("$5 and $10"));
  });
});

describe("acpChat.css markdown typography", () => {
  it("overrides .turn-card .text white-space: pre-wrap on .markdown-body turns", () => {
    const css = fs.readFileSync(path.join(extRoot, "media", "acpChat.css"), "utf8");
    assert.match(
      css,
      /\.turn-card\s+\.text\.markdown-body\s*,\s*\.markdown-body\s*\{[^}]*white-space:\s*normal;/
    );
  });
});
