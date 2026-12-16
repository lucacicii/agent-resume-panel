#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  BracketedPasteTracker,
  OutputBatcher,
  formatTerminalPaste,
  rewriteKittyFileMediaToDirect
} = require("../out/terminal/herdrStreamUtils.js");
const { buildCleanLocalPtyEnv, spawnPythonPty } = require("../out/terminal/pythonPtyBridge.js");

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("OutputBatcher coalesces small chunks, flushes large batches immediately, and stops after dispose", async () => {
  const flushed = [];
  const batcher = new OutputBatcher((batch) => flushed.push(batch), 15);

  batcher.push("hello ");
  batcher.push("world");
  assert.equal(flushed.length, 0);

  await delay(30);
  assert.deepEqual(flushed, ["hello world"]);

  const huge = "x".repeat(65_536);
  batcher.push(huge);
  assert.equal(flushed.length, 2);
  assert.equal(flushed[1], huge);

  batcher.dispose();
  batcher.push("ignored after dispose");
  batcher.flush();
  await delay(30);
  assert.equal(flushed.length, 2);
});

test("BracketedPasteTracker tracks DECSET 2004 across chunk splits and resets on RIS/DECSTR", () => {
  const tracker = new BracketedPasteTracker();
  assert.equal(tracker.enabled, false);
  assert.equal(formatTerminalPaste("abc", tracker.enabled), "abc");

  // Split `\x1b[?2004h` across three chunks
  tracker.feed("normal text \x1b[");
  assert.equal(tracker.enabled, false);
  tracker.feed("?200");
  assert.equal(tracker.enabled, false);
  tracker.feed("4h prompt");
  assert.equal(tracker.enabled, true);
  assert.equal(formatTerminalPaste("abc", tracker.enabled), "\x1b[200~abc\x1b[201~");

  // Disable via split `\x1b[?2004l`
  tracker.feed("\x1b[?2004");
  assert.equal(tracker.enabled, true);
  tracker.feed("l");
  assert.equal(tracker.enabled, false);

  // Re-enable then reset via RIS (`\x1bc`) and DECSTR (`\x1b[!p`)
  tracker.feed("\x1b[?2004h");
  assert.equal(tracker.enabled, true);
  tracker.feed("\x1bc");
  assert.equal(tracker.enabled, false);

  tracker.feed("\x1b[?2004h");
  assert.equal(tracker.enabled, true);
  tracker.feed("\x1b[!p");
  assert.equal(tracker.enabled, false);

  // Combined multi-param DECSET/DECRST (`\x1b[?1004;2004h` / `\x1b[?1004;2004l`) and unrelated modes
  tracker.feed("\x1b[?1004;");
  assert.equal(tracker.enabled, false);
  tracker.feed("2004h");
  assert.equal(tracker.enabled, true);
  tracker.feed("\x1b[?25l\x1b[?1000h");
  assert.equal(tracker.enabled, true, "unrelated DECSET/DECRST must not clear 2004");
  tracker.feed("\x1b[?1000;2004;1004l");
  assert.equal(tracker.enabled, false);
});

test("rewriteKittyFileMediaToDirect passes non-file sequences untouched and rewrites small t=f files", async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "herdr-kitty-test-"));
  try {
    const imgPath = path.join(tmpDir, "tiny.png");
    const payloadBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await fs.promises.writeFile(imgPath, payloadBytes);

    const state = { remainder: "" };
    const directSeq = "\x1b_Ga=T,f=100,t=d;iVBORw0KGgo=\x1b\\";
    assert.equal(await rewriteKittyFileMediaToDirect(directSeq, state), directSeq);

    const encodedPath = Buffer.from(imgPath, "utf8").toString("base64");
    const fileSeq = `before\x1b_Ga=T,f=100,t=f,i=7;${encodedPath}\x1b\\after`;
    const rewritten = await rewriteKittyFileMediaToDirect(fileSeq, state);
    assert.equal(
      rewritten,
      `before\x1b_Ga=T,f=100,i=7,t=d;${payloadBytes.toString("base64")}\x1b\\after`
    );
    assert.equal(state.remainder, "");
    // `t=f` must NOT delete the source file
    assert.equal(fs.existsSync(imgPath), true);
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test("rewriteKittyFileMediaToDirect chunks >4096 base64 payloads with m=1/m=0 and handles offset/size + byte splits", async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "herdr-kitty-chunk-"));
  try {
    const imgPath = path.join(tmpDir, "large.bin");
    const raw = Buffer.alloc(9000);
    for (let i = 0; i < raw.length; i += 1) {
      raw[i] = i % 251;
    }
    await fs.promises.writeFile(imgPath, raw);

    // Slice with o=100 and S=7000 -> base64 length ~9336 (3 Kitty chunks: 4096 + 4096 + 1144)
    const encodedPath = Buffer.from(imgPath, "utf8").toString("base64");
    const fullInput = `HEAD\x1b_Ga=T,f=100,t=f,o=100,S=7000;${encodedPath}\x1b\\TAIL`;

    // Feed chunk-by-chunk including splits right at `\x1b`, `\x1b_`, and mid-payload
    const cutPoints = [4, 5, 6, 7, 15, 32, fullInput.length - 6, fullInput.length - 5, fullInput.length];
    const state = { remainder: "" };
    let out = "";
    let prev = 0;
    for (const cut of cutPoints) {
      out += await rewriteKittyFileMediaToDirect(fullInput.slice(prev, cut), state);
      prev = cut;
    }
    assert.equal(state.remainder, "");
    assert.ok(out.startsWith("HEAD"));
    assert.ok(out.endsWith("TAIL"));

    const inner = out.slice(4, -4);
    const frames = [...inner.matchAll(/\x1b_G([^;]*);([^\x1b]*)\x1b\\/g)];
    assert.equal(frames.length, 3);
    assert.equal(frames[0][1], "a=T,f=100,t=d,m=1");
    assert.equal(frames[0][2].length, 4096);
    assert.equal(frames[1][1], "m=1");
    assert.equal(frames[1][2].length, 4096);
    assert.equal(frames[2][1], "m=0");

    const reassembled = Buffer.from(frames.map((m) => m[2]).join(""), "base64");
    assert.deepEqual(reassembled, raw.subarray(100, 7100));
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test("rewriteKittyFileMediaToDirect cleans up t=t only inside os.tmpdir() with tty-graphics-protocol marker", async () => {
  const safeTmpFile = path.join(os.tmpdir(), `tty-graphics-protocol-test-${Date.now()}.bin`);
  const nonMarkerTmpFile = path.join(os.tmpdir(), `keep-me-${Date.now()}.bin`);
  await fs.promises.writeFile(safeTmpFile, Buffer.from("abc"));
  await fs.promises.writeFile(nonMarkerTmpFile, Buffer.from("def"));

  try {
    const state = { remainder: "" };
    const seq1 = `\x1b_Ga=T,f=100,t=t;${Buffer.from(safeTmpFile).toString("base64")}\x1b\\`;
    const out1 = await rewriteKittyFileMediaToDirect(seq1, state);
    assert.equal(out1, `\x1b_Ga=T,f=100,t=d;${Buffer.from("abc").toString("base64")}\x1b\\`);
    assert.equal(fs.existsSync(safeTmpFile), false, "expected marked temp file under tmpdir to be deleted");

    const seq2 = `\x1b_Ga=T,f=100,t=t;${Buffer.from(nonMarkerTmpFile).toString("base64")}\x1b\\`;
    const out2 = await rewriteKittyFileMediaToDirect(seq2, state);
    assert.equal(out2, `\x1b_Ga=T,f=100,t=d;${Buffer.from("def").toString("base64")}\x1b\\`);
    assert.equal(fs.existsSync(nonMarkerTmpFile), true, "expected unmarked file not to be deleted");

    // Multi-chunk incoming file sequence (m=1) must be passed through untouched
    const seq3 = `\x1b_Ga=T,f=100,t=f,m=1;${Buffer.from(nonMarkerTmpFile).toString("base64")}\x1b\\`;
    assert.equal(await rewriteKittyFileMediaToDirect(seq3, state), seq3);

    // Sensitive paths must never be read or rewritten
    const secretSeq = `\x1b_Ga=T,f=100,t=f;${Buffer.from("/etc/passwd").toString("base64")}\x1b\\`;
    assert.equal(await rewriteKittyFileMediaToDirect(secretSeq, state), secretSeq);

    const sshPath = path.join(os.homedir(), ".ssh", "id_rsa");
    const sshSeq = `\x1b_Ga=T,f=100,t=f;${Buffer.from(sshPath).toString("base64")}\x1b\\`;
    assert.equal(await rewriteKittyFileMediaToDirect(sshSeq, state), sshSeq);

    // Symlink placed inside os.tmpdir() pointing outside tmpdir must be rejected
    if (process.platform !== "win32") {
      const outsideDir = await fs.promises.mkdtemp(path.join(os.homedir(), ".herdr-symlink-test-"));
      const outsideSecret = path.join(outsideDir, "plain.txt");
      const tmpSymlink = path.join(os.tmpdir(), `tty-graphics-protocol-link-${Date.now()}.bin`);
      try {
        await fs.promises.writeFile(outsideSecret, "TOP_SECRET_DATA");
        await fs.promises.symlink(outsideSecret, tmpSymlink);
        const linkSeq = `\x1b_Ga=T,f=100,t=t;${Buffer.from(tmpSymlink).toString("base64")}\x1b\\`;
        assert.equal(await rewriteKittyFileMediaToDirect(linkSeq, state), linkSeq);
        assert.equal(fs.existsSync(outsideSecret), true, "symlink target outside tmpdir must not be deleted");
      } finally {
        await fs.promises.rm(tmpSymlink, { force: true });
        await fs.promises.rm(outsideDir, { recursive: true, force: true });
      }
    }
  } finally {
    await fs.promises.rm(safeTmpFile, { force: true });
    await fs.promises.rm(nonMarkerTmpFile, { force: true });
  }
});

test("buildCleanLocalPtyEnv strips Electron and Extension Host variables", () => {
  const prevElectron = process.env.ELECTRON_RUN_AS_NODE;
  const prevIpc = process.env.VSCODE_IPC_HOOK;
  process.env.ELECTRON_RUN_AS_NODE = "1";
  process.env.VSCODE_IPC_HOOK = "/tmp/fake.sock";
  try {
    const clean = buildCleanLocalPtyEnv({ CUSTOM_TEST_VAR: "ok" });
    assert.equal(clean.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(clean.VSCODE_IPC_HOOK, undefined);
    assert.equal(clean.TERM, "xterm-256color");
    assert.equal(clean.COLORTERM, "truecolor");
    assert.equal(clean.CUSTOM_TEST_VAR, "ok");
  } finally {
    if (prevElectron === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = prevElectron;
    if (prevIpc === undefined) delete process.env.VSCODE_IPC_HOOK;
    else process.env.VSCODE_IPC_HOOK = prevIpc;
  }
});

test("spawnPythonPty runs an interactive POSIX PTY with resize and exit propagation", { skip: process.platform === "win32" }, async () => {
  const pty = spawnPythonPty({
    shell: "/bin/sh",
    args: [],
    cwd: os.tmpdir(),
    cols: 80,
    rows: 24
  });
  assert.ok(pty, "expected python3 PTY helper to spawn on POSIX");
  assert.equal(pty.backend, "python3");

  let output = "";
  const exitPromise = new Promise((resolve) => {
    pty.onExit((info) => resolve(info.exitCode));
  });
  pty.onData((chunk) => {
    output += chunk;
  });

  pty.resize(100, 30);
  pty.write("stty size; echo PTY_BRIDGE_OK; exit 0\n");

  let timeoutId;
  const code = await Promise.race([
    exitPromise,
    new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        pty.kill();
        reject(new Error(`Timed out waiting for python PTY exit. Output so far: ${output}`));
      }, 4000);
    })
  ]).finally(() => {
    clearTimeout(timeoutId);
  });
  assert.equal(code, 0);
  assert.ok(output.includes("PTY_BRIDGE_OK"), `expected PTY_BRIDGE_OK in output, got: ${output}`);
  assert.ok(output.includes("30 100"), `expected resized stty size '30 100' in output, got: ${output}`);
});
