#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  BracketedPasteTracker,
  HERDR_EXIT_CHECK_TIMEOUT_MS,
  OutputBatcher,
  classifyHerdrTabSnapshot,
  formatLocalAutoExitCommand,
  formatTerminalPaste,
  isHcTerminalNotFoundError,
  isHerdrTerminalEnded,
  resolveHerdrMissingSnapshotClose,
  resolveHerdrRemoteCloseAction,
  rewriteKittyFileMediaToDirect
} = require("../out/terminal/herdrStreamUtils.js");
const { buildCleanLocalPtyEnv, spawnPythonPty } = require("../out/terminal/pythonPtyBridge.js");
const { HcClient } = require("../out/herdr/hcClient.js");
const { FRAME_CLOSE, FRAME_CREDIT, FRAME_DATA } = require("../out/herdr/types.js");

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

function encodeFrame(channel, kind, payload = Buffer.alloc(0)) {
  const hdr = Buffer.allocUnsafe(9);
  hdr.writeUInt32LE(channel >>> 0, 0);
  hdr.writeUInt8(kind & 0xff, 4);
  hdr.writeUInt32LE(payload.length >>> 0, 5);
  return payload.length > 0 ? Buffer.concat([hdr, payload]) : hdr;
}

test("HcClient.attach preserves initial FRAME_DATA bundled with the RPC reply and returns credit", async () => {
  if (process.platform === "win32") {
    return;
  }

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hc-attach-frame-test-"));
  const sockPath = path.join(tmpDir, "hc.sock");
  const initialPaint = "\x1b[!p\x1b[H\x1b[2JHISTORY_LINE_1\r\nHISTORY_LINE_2\r\n";
  const liveChunk = "LIVE_LINE_3\r\n";
  const receivedCredits = [];

  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    let handshaked = false;

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshaked) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          return;
        }
        const hello = JSON.parse(buf.subarray(0, nl).toString("utf8"));
        buf = buf.subarray(nl + 1);
        handshaked = true;
        socket.write(
          JSON.stringify({ jsonrpc: "2.0", id: hello.id, result: { framed: true } }) + "\n"
        );
      }

      while (buf.length >= 9) {
        const channel = buf.readUInt32LE(0);
        const kind = buf.readUInt8(4);
        const len = buf.readUInt32LE(5);
        if (buf.length < 9 + len) {
          break;
        }
        const payload = Buffer.from(buf.subarray(9, 9 + len));
        buf = buf.subarray(9 + len);

        if (channel === 0 && kind === FRAME_DATA) {
          const req = JSON.parse(payload.toString("utf8"));
          const rpcResp = Buffer.from(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                channel: 1,
                terminal: {
                  address: "t1",
                  cols: 80,
                  rows: 24,
                  labels: {},
                  argv: [],
                  cwd: "/",
                  state: "running",
                  created_ms: 0,
                  screen: "exact"
                },
                resize_notifications: true,
                automatic_input: true
              }
            }) + "\n",
            "utf8"
          );
          // Write channel-0 RPC response and channel-1 initial paint in a single packet.
          socket.write(
            Buffer.concat([
              encodeFrame(0, FRAME_DATA, rpcResp),
              encodeFrame(1, FRAME_DATA, Buffer.from(initialPaint, "utf8"))
            ])
          );
          setTimeout(() => {
            if (!socket.destroyed) {
              socket.write(encodeFrame(1, FRAME_DATA, Buffer.from(liveChunk, "utf8")));
            }
          }, 20);
        } else if (channel === 1 && kind === FRAME_CREDIT && payload.length === 4) {
          receivedCredits.push(payload.readUInt32LE(0));
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  try {
    const client = new HcClient(sockPath);
    const stream = await client.attach({
      terminal: "t1",
      cols: 80,
      rows: 24,
      history: 1000,
      resize_notifications: true
    });

    let received = "";
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for attach data. Received: ${JSON.stringify(received)}`));
      }, 2000);
      stream.on("data", (chunk) => {
        received += chunk.toString("utf8");
        if (received.includes(liveChunk)) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    assert.equal(received, initialPaint + liveChunk);
    await delay(20);
    assert.deepEqual(receivedCredits, [
      Buffer.byteLength(initialPaint, "utf8"),
      Buffer.byteLength(liveChunk, "utf8")
    ]);
    stream.close();
  } finally {
    server.close();
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test("HcClient.attach holds credit until data listener attaches and delivers close to close-only listeners", async () => {
  if (process.platform === "win32") {
    return;
  }

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hc-attach-close-test-"));
  const sockPath = path.join(tmpDir, "hc.sock");
  const initialPaint = "EARLY_DATA\r\n";
  const receivedCredits = [];

  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    let handshaked = false;

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshaked) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          return;
        }
        const hello = JSON.parse(buf.subarray(0, nl).toString("utf8"));
        buf = buf.subarray(nl + 1);
        handshaked = true;
        socket.write(
          JSON.stringify({ jsonrpc: "2.0", id: hello.id, result: { framed: true } }) + "\n"
        );
      }

      while (buf.length >= 9) {
        const channel = buf.readUInt32LE(0);
        const kind = buf.readUInt8(4);
        const len = buf.readUInt32LE(5);
        if (buf.length < 9 + len) {
          break;
        }
        const payload = Buffer.from(buf.subarray(9, 9 + len));
        buf = buf.subarray(9 + len);

        if (channel === 0 && kind === FRAME_DATA) {
          const req = JSON.parse(payload.toString("utf8"));
          const rpcResp = Buffer.from(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                channel: 1,
                terminal: {
                  address: "t1",
                  cols: 80,
                  rows: 24,
                  labels: {},
                  argv: [],
                  cwd: "/",
                  state: "running",
                  created_ms: 0,
                  screen: "exact"
                },
                resize_notifications: true,
                automatic_input: true
              }
            }) + "\n",
            "utf8"
          );
          socket.write(
            Buffer.concat([
              encodeFrame(0, FRAME_DATA, rpcResp),
              encodeFrame(1, FRAME_DATA, Buffer.from(initialPaint, "utf8")),
              encodeFrame(1, FRAME_CLOSE)
            ])
          );
        } else if (channel === 1 && kind === FRAME_CREDIT && payload.length === 4) {
          receivedCredits.push(payload.readUInt32LE(0));
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  try {
    const client = new HcClient(sockPath);
    const stream = await client.attach({
      terminal: "t1",
      cols: 80,
      rows: 24,
      history: 1000,
      resize_notifications: true
    });

    await delay(25);
    assert.deepEqual(receivedCredits, [], "credit should not be returned before a data listener attaches");

    const closeReason = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for close-only listener")), 1000);
      stream.on("close", (reason) => {
        clearTimeout(timer);
        resolve(reason);
      });
    });
    assert.equal(closeReason, "remote_close");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test("HcClient.subscribeEvents preserves bundled events with deferred credit and notifies close-only listeners on later close", async () => {
  if (process.platform === "win32") {
    return;
  }

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hc-events-frame-test-"));
  const sockPath = path.join(tmpDir, "hc.sock");
  const bundledEvent = JSON.stringify({ type: "terminal.updated", address: "t1" });
  const sockets = new Set();
  const receivedCredits = [];
  let connectionIndex = 0;

  const server = net.createServer((socket) => {
    const connIdx = connectionIndex++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));

    let buf = Buffer.alloc(0);
    let handshaked = false;

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!handshaked) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          return;
        }
        const hello = JSON.parse(buf.subarray(0, nl).toString("utf8"));
        buf = buf.subarray(nl + 1);
        handshaked = true;
        socket.write(
          JSON.stringify({ jsonrpc: "2.0", id: hello.id, result: { framed: true } }) + "\n"
        );
      }

      while (buf.length >= 9) {
        const channel = buf.readUInt32LE(0);
        const kind = buf.readUInt8(4);
        const len = buf.readUInt32LE(5);
        if (buf.length < 9 + len) {
          break;
        }
        const payload = Buffer.from(buf.subarray(9, 9 + len));
        buf = buf.subarray(9 + len);

        if (channel === 0 && kind === FRAME_DATA) {
          const req = JSON.parse(payload.toString("utf8"));
          const rpcResp = Buffer.from(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: { channel: 2, terminals: [] }
            }) + "\n",
            "utf8"
          );
          socket.write(
            Buffer.concat([
              encodeFrame(0, FRAME_DATA, rpcResp),
              encodeFrame(2, FRAME_DATA, Buffer.from(bundledEvent, "utf8"))
            ])
          );
          if (connIdx === 1) {
            setTimeout(() => {
              if (!socket.destroyed) {
                socket.write(encodeFrame(2, FRAME_CLOSE));
              }
            }, 30);
          }
        } else if (channel === 2 && kind === FRAME_CREDIT && payload.length === 4) {
          receivedCredits.push(payload.readUInt32LE(0));
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  try {
    const client = new HcClient(sockPath);

    // 1. Bundled event arrives before listener; credit is deferred until event listener attaches.
    const stream1 = await client.subscribeEvents();
    await delay(20);
    assert.deepEqual(receivedCredits, [], "event credit should be held until an event listener attaches");

    const receivedEvent = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for bundled event")), 1000);
      stream1.on("event", (ev) => {
        clearTimeout(timer);
        resolve(ev);
      });
    });
    assert.deepEqual(receivedEvent, JSON.parse(bundledEvent));
    await delay(20);
    assert.deepEqual(receivedCredits, [Buffer.byteLength(bundledEvent, "utf8")]);
    stream1.close();

    // 2. Close-only listener registered while event is buffered still receives a later FRAME_CLOSE.
    const stream2 = await client.subscribeEvents();
    const closeReason = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for later close on close-only event stream")), 1000);
      stream2.on("close", (reason) => {
        clearTimeout(timer);
        resolve(reason);
      });
    });
    assert.equal(closeReason, "remote_close");
  } finally {
    for (const s of sockets) {
      s.destroy();
    }
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test("resolveHerdrRemoteCloseAction closes only when a live terminal ends or disappears while daemon is up", async () => {
  assert.equal(isHerdrTerminalEnded({ state: "live" }), false);
  assert.equal(isHerdrTerminalEnded({ state: "finished" }), true);
  assert.equal(isHerdrTerminalEnded(undefined), false);

  assert.equal(isHcTerminalNotFoundError(new Error('hc rpc error (-32000): no terminal "t1"')), true);
  assert.equal(isHcTerminalNotFoundError(new Error("hc rpc error (-32000): terminal not found")), true);
  assert.equal(isHcTerminalNotFoundError(new Error("dial hc socket /tmp/hc.sock: ENOENT")), false);
  assert.equal(isHcTerminalNotFoundError(new Error('hc RPC "terminal.get" timed out after 6000ms')), false);

  // Ctrl+C / /exit -> FRAME_CLOSE ("remote_close") and terminal is now finished
  assert.equal(
    await resolveHerdrRemoteCloseAction({
      reason: "remote_close",
      wasLive: true,
      daemonAvailable: true,
      lookupTerminal: async () => ({ state: "finished" })
    }),
    "close"
  );

  // Terminal removed (--rm / hc rm) while daemon is online
  assert.equal(
    await resolveHerdrRemoteCloseAction({
      reason: "remote_close",
      wasLive: true,
      daemonAvailable: true,
      lookupTerminal: async () => {
        throw new Error('hc rpc error (-32000): no terminal "t1"');
      }
    }),
    "close"
  );

  // Stream closed remotely while terminal is still live -> keep tab detached
  assert.equal(
    await resolveHerdrRemoteCloseAction({
      reason: "remote_close",
      wasLive: true,
      daemonAvailable: true,
      lookupTerminal: async () => ({ state: "live" })
    }),
    "detach"
  );

  // Daemon offline on remote_close -> must never invoke lookupTerminal or close
  let offlineLookupCalled = false;
  assert.equal(
    await resolveHerdrRemoteCloseAction({
      reason: "remote_close",
      wasLive: true,
      daemonAvailable: false,
      lookupTerminal: async () => {
        offlineLookupCalled = true;
        return { state: "finished" };
      }
    }),
    "detach"
  );
  assert.equal(offlineLookupCalled, false);

  // Daemon dropped / restarted -> socket closed (must never look up or close)
  let lookupCalled = false;
  assert.equal(
    await resolveHerdrRemoteCloseAction({
      reason: "socket closed",
      wasLive: true,
      daemonAvailable: false,
      lookupTerminal: async () => {
        lookupCalled = true;
        return { state: "finished" };
      }
    }),
    "detach"
  );
  assert.equal(lookupCalled, false);

  // Lookup fails because daemon socket dropped or timed out -> keep tab detached
  assert.equal(
    await resolveHerdrRemoteCloseAction({
      reason: "remote_close",
      wasLive: true,
      daemonAvailable: true,
      lookupTerminal: async () => {
        throw new Error("dial hc socket /tmp/hc.sock: ECONNREFUSED");
      }
    }),
    "detach"
  );

  // Already-finished terminal opened for inspection -> keep detached
  assert.equal(
    await resolveHerdrRemoteCloseAction({
      reason: "remote_close",
      wasLive: false,
      daemonAvailable: true,
      lookupTerminal: async () => ({ state: "finished" })
    }),
    "detach"
  );
});

test("classifyHerdrTabSnapshot and resolveHerdrMissingSnapshotClose protect against stale or transient empty snapshots", async () => {
  // Brand-new terminal not yet seen live -> never close or verify
  assert.equal(
    classifyHerdrTabSnapshot({
      seenLive: false,
      daemonAvailable: true,
      terminal: undefined
    }),
    "keep"
  );
  assert.equal(
    classifyHerdrTabSnapshot({
      seenLive: false,
      daemonAvailable: true,
      terminal: { state: "finished" }
    }),
    "keep"
  );

  // Daemon offline -> keep
  assert.equal(
    classifyHerdrTabSnapshot({
      seenLive: true,
      daemonAvailable: false,
      terminal: undefined
    }),
    "keep"
  );

  // Live terminal -> keep
  assert.equal(
    classifyHerdrTabSnapshot({
      seenLive: true,
      daemonAvailable: true,
      terminal: { state: "live" }
    }),
    "keep"
  );

  // Explicitly finished in snapshot -> close immediately without RPC
  assert.equal(
    classifyHerdrTabSnapshot({
      seenLive: true,
      daemonAvailable: true,
      terminal: { state: "finished" }
    }),
    "close"
  );

  // Missing from snapshot (e.g. herdr-bridge transient empty refresh or listTerminals(false)) -> verify via RPC
  assert.equal(
    classifyHerdrTabSnapshot({
      seenLive: true,
      daemonAvailable: true,
      terminal: undefined
    }),
    "verify"
  );

  // Transient empty snapshot while terminal is actually still live -> do NOT close
  assert.equal(
    await resolveHerdrMissingSnapshotClose({
      seenLive: true,
      daemonAvailable: true,
      lookupTerminal: async () => ({ state: "live" })
    }),
    false
  );

  // Transient empty snapshot while daemon hiccups -> do NOT close
  assert.equal(
    await resolveHerdrMissingSnapshotClose({
      seenLive: true,
      daemonAvailable: true,
      lookupTerminal: async () => {
        throw new Error("dial hc socket /tmp/hc.sock: ECONNREFUSED");
      }
    }),
    false
  );

  // Missing from snapshot and confirmed finished or removed -> close
  assert.equal(
    await resolveHerdrMissingSnapshotClose({
      seenLive: true,
      daemonAvailable: true,
      lookupTerminal: async () => ({ state: "finished" })
    }),
    true
  );
  assert.equal(
    await resolveHerdrMissingSnapshotClose({
      seenLive: true,
      daemonAvailable: true,
      lookupTerminal: async () => {
        throw new Error('hc rpc error (-32000): no terminal "t1"');
      }
    }),
    true
  );

  // Daemon offline during missing-snapshot verification -> short-circuit without RPC
  let missingOfflineCalled = false;
  assert.equal(
    await resolveHerdrMissingSnapshotClose({
      seenLive: true,
      daemonAvailable: false,
      lookupTerminal: async () => {
        missingOfflineCalled = true;
        return { state: "finished" };
      }
    }),
    false
  );
  assert.equal(missingOfflineCalled, false);
});

test("HcClient end-to-end FRAME_CLOSE + getTerminal resolves finished, removed, live, and short-timeout hangs", async () => {
  if (process.platform === "win32") {
    return;
  }

  assert.equal(HERDR_EXIT_CHECK_TIMEOUT_MS, 1000);

  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "hc-exit-close-test-"));
  const sockPath = path.join(tmpDir, "hc.sock");
  const sockets = new Set();
  const modeByAddress = new Map([
    ["t-finished", "finished"],
    ["t-removed", "removed"],
    ["t-live", "live"],
    ["t-hang", "hang"]
  ]);

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));

    let buf = Buffer.alloc(0);
    let framed = false;

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!framed) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          return;
        }
        const msg = JSON.parse(buf.subarray(0, nl).toString("utf8"));
        buf = buf.subarray(nl + 1);
        if (msg.method === "hello") {
          framed = true;
          socket.write(
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { framed: true } }) + "\n"
          );
        } else if (msg.method === "terminal.get") {
          const addr = msg.params?.terminal;
          const mode = modeByAddress.get(addr);
          if (mode === "hang") {
            return;
          }
          if (mode === "removed") {
            socket.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: `no terminal "${addr}"` }
              }) + "\n"
            );
            return;
          }
          socket.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                address: addr,
                state: mode === "finished" ? "finished" : "live",
                cols: 80,
                rows: 24
              }
            }) + "\n"
          );
          return;
        }
      }

      while (framed && buf.length >= 9) {
        const channel = buf.readUInt32LE(0);
        const kind = buf.readUInt8(4);
        const len = buf.readUInt32LE(5);
        if (buf.length < 9 + len) {
          break;
        }
        const payload = Buffer.from(buf.subarray(9, 9 + len));
        buf = buf.subarray(9 + len);

        if (channel === 0 && kind === FRAME_DATA) {
          const req = JSON.parse(payload.toString("utf8"));
          const addr = req.params?.terminal;
          const rpcResp = Buffer.from(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                channel: 1,
                terminal: { address: addr, state: "live", cols: 80, rows: 24 },
                resize_notifications: true,
                automatic_input: false
              }
            }),
            "utf8"
          );
          socket.write(Buffer.concat([encodeFrame(0, FRAME_DATA, rpcResp), encodeFrame(1, FRAME_CLOSE)]));
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  try {
    const client = new HcClient(sockPath);

    const runCase = async (address, timeoutMs = HERDR_EXIT_CHECK_TIMEOUT_MS) => {
      const stream = await client.attach({ terminal: address, cols: 80, rows: 24 });
      const wasLive = stream.meta.terminal.state === "live";
      const reason = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for close on ${address}`)), 1000);
        stream.on("close", (r) => {
          clearTimeout(timer);
          resolve(r);
        });
      });
      return resolveHerdrRemoteCloseAction({
        reason,
        wasLive,
        daemonAvailable: true,
        lookupTerminal: () => client.getTerminal(address, timeoutMs)
      });
    };

    assert.equal(await runCase("t-finished"), "close");
    assert.equal(await runCase("t-removed"), "close");
    assert.equal(await runCase("t-live"), "detach");

    const startedAt = Date.now();
    assert.equal(await runCase("t-hang", 120), "detach");
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 1000, `expected short timeout to resolve promptly, took ${elapsedMs}ms`);
  } finally {
    for (const s of sockets) {
      s.destroy();
    }
    await new Promise((resolve) => server.close(resolve));
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test("formatLocalAutoExitCommand wraps startup commands per shell and exits POSIX shells on Ctrl+C", async () => {
  assert.equal(formatLocalAutoExitCommand("   ", "darwin", "/bin/zsh"), "");
  assert.equal(
    formatLocalAutoExitCommand("agy --conversation 'abc'", "darwin", "/bin/zsh"),
    "trap 'exit 130' INT; agy --conversation 'abc'; exit"
  );
  assert.equal(
    formatLocalAutoExitCommand("omp -r 'abc'", "linux", "/usr/bin/fish"),
    "omp -r 'abc'; exit"
  );
  assert.equal(
    formatLocalAutoExitCommand("agy", "win32", "C:\\Windows\\System32\\cmd.exe"),
    "agy & exit"
  );
  assert.equal(
    formatLocalAutoExitCommand("agy", "win32", "powershell.exe"),
    "agy; exit"
  );

  if (process.platform === "win32") {
    return;
  }

  const pty = spawnPythonPty({
    shell: "/bin/sh",
    args: [],
    cwd: os.tmpdir(),
    cols: 80,
    rows: 24
  });
  assert.ok(pty, "expected python3 PTY helper to spawn on POSIX");
  try {
    const exitPromise = new Promise((resolve) => {
      pty.onExit((info) => resolve(info.exitCode));
    });
    await delay(150);
    pty.write(`${formatLocalAutoExitCommand("sleep 5", "darwin", "/bin/sh")}\r`);
    await delay(250);
    pty.write("\x03");
    const exitCode = await Promise.race([
      exitPromise,
      delay(2500).then(() => "TIMEOUT")
    ]);
    assert.equal(exitCode, 130);
  } finally {
    pty.kill();
  }
});
