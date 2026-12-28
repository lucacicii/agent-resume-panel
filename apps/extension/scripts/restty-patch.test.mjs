#!/usr/bin/env node

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RESTTY_PATCHES, patchResttyBundle } from "./patch-restty.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const bundlePath = path.resolve(scriptDir, "..", "node_modules", "restty", "dist", "restty.esm.js");

test("patchResttyBundle patches the installed restty bundle into valid ESM", () => {
  const source = fs.readFileSync(bundlePath, "utf8");
  const patched = patchResttyBundle(source);

  for (const patch of RESTTY_PATCHES) {
    assert.equal(patched.includes(patch.find), false, `anchor for "${patch.name}" should be replaced`);
    assert.equal(patched.includes(patch.replace), true, `replacement for "${patch.name}" should be present`);
  }

  const check = spawnSync(process.execPath, ["--input-type=module", "--check"], {
    input: patched,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024
  });
  assert.equal(check.status, 0, check.stderr);
});

test("patchResttyBundle fails loudly when an anchor is missing", () => {
  assert.throws(() => patchResttyBundle(""), /expected exactly 1 anchor match, found 0/);
});

test("patchResttyBundle covers scrollback selection and preview API hooks", () => {
  const source = fs.readFileSync(bundlePath, "utf8");
  const patched = patchResttyBundle(source);

  assert.equal(patched.includes("var wo=28,lS=15;"), true);
  assert.equal(patched.includes("V.shiftKey&&a.active&&a.anchor"), true);
  assert.equal(patched.includes("B.shiftKey&&B.deltaY===0&&B.deltaX!==0?B.deltaX:B.deltaY"), true);
  assert.equal(patched.includes("resttyOnAfterWheel(h)"), true);
  assert.equal(patched.includes("scrollViewportByLines:t.scrollViewportByLines"), true);
  assert.equal(patched.includes("getScrollMetrics:t.getScrollMetrics"), true);
  assert.equal(patched.includes("isAltScreen:()=>x.isAltScreen()"), true);
  assert.equal(patched.includes("resttyTotal+(I||24)"), true);
});
