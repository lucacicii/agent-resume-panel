import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  buildInstallHerdrCoreCommand,
  ensureHerdrDaemonRunning,
  findHcBinary,
  withLocalBinPath
} from "../../out/herdr/hcDaemon.js";

test("withLocalBinPath prepends ~/.local/bin only when absent", () => {
  const homeDir = "/Users/tester";
  const localBin = path.join(homeDir, ".local", "bin");
  const first = withLocalBinPath({ PATH: "/usr/bin:/bin" }, homeDir);
  assert.equal(first.PATH, `${localBin}${path.delimiter}/usr/bin:/bin`);

  const second = withLocalBinPath({ PATH: `${localBin}${path.delimiter}/usr/bin` }, homeDir);
  assert.equal(second.PATH, `${localBin}${path.delimiter}/usr/bin`);
});

test("findHcBinary resolves HC_BIN, PATH, and fallback ~/.local/bin/hc", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-daemon-find-"));
  const binDir = path.join(tmpDir, "bin");
  const localBinDir = path.join(tmpDir, "home", ".local", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(localBinDir, { recursive: true });

  const pathHc = path.join(binDir, "hc");
  const localHc = path.join(localBinDir, "hc");
  const explicitHc = path.join(tmpDir, "custom-hc");
  fs.writeFileSync(pathHc, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(localHc, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(explicitHc, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  try {
    assert.equal(
      findHcBinary({
        env: { HC_BIN: explicitHc, PATH: binDir },
        homeDir: path.join(tmpDir, "home"),
        platform: "darwin"
      }),
      explicitHc
    );

    assert.equal(
      findHcBinary({
        env: { PATH: binDir },
        homeDir: path.join(tmpDir, "home"),
        platform: "darwin"
      }),
      pathHc
    );

    assert.equal(
      findHcBinary({
        env: { PATH: "/nonexistent-dir" },
        homeDir: path.join(tmpDir, "home"),
        platform: "darwin"
      }),
      localHc
    );

    assert.equal(
      findHcBinary({
        env: { PATH: "/nonexistent-dir" },
        homeDir: path.join(tmpDir, "empty-home"),
        platform: "darwin",
        extraCandidates: []
      }),
      undefined
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ensureHerdrDaemonRunning auto-starts once on concurrent calls and skips custom sockets", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-daemon-ensure-"));
  const binDir = path.join(tmpDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const fakeHc = path.join(binDir, "hc");
  fs.writeFileSync(fakeHc, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const defaultSock = path.join(tmpDir, "default.sock");
  const customSock = path.join(tmpDir, "custom.sock");

  try {
    // 1. Offline -> auto-starts once under concurrent calls
    let running = false;
    let startCalls = 0;
    const client = {
      getSocketPath: () => defaultSock,
      serverStatus: async () => {
        if (!running) {
          throw new Error("ENOENT");
        }
        return { version: "0.1.0", pid: 123, live: 0 };
      }
    };

    const opts = {
      env: { PATH: binDir },
      homeDir: tmpDir,
      platform: "darwin",
      defaultSocketPath: defaultSock,
      startFn: async (bin) => {
        assert.equal(bin, fakeHc);
        startCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        running = true;
      }
    };

    const [a, b] = await Promise.all([
      ensureHerdrDaemonRunning(client, opts),
      ensureHerdrDaemonRunning(client, opts)
    ]);
    assert.equal(startCalls, 1);
    assert.equal(a.running, true);
    assert.equal(a.started, true);
    assert.equal(a.hcInstalled, true);
    assert.equal(b.running, true);

    // 2. Already running -> does not call startFn again
    const already = await ensureHerdrDaemonRunning(client, opts);
    assert.equal(startCalls, 1);
    assert.equal(already.running, true);
    assert.equal(already.started, false);

    // 3. Custom socket -> never auto-starts local daemon
    const customClient = {
      getSocketPath: () => customSock,
      serverStatus: async () => {
        throw new Error("ENOENT");
      }
    };
    const customRes = await ensureHerdrDaemonRunning(customClient, opts);
    assert.equal(customRes.running, false);
    assert.equal(customRes.started, false);
    assert.equal(customRes.hcInstalled, true);
    assert.equal(startCalls, 1);

    // 4. Missing hc binary -> returns hcInstalled: false
    const missingRes = await ensureHerdrDaemonRunning(
      {
        getSocketPath: () => path.join(tmpDir, "other-default.sock"),
        serverStatus: async () => {
          throw new Error("ENOENT");
        }
      },
      {
        env: { PATH: "/nonexistent-dir" },
        homeDir: path.join(tmpDir, "no-home"),
        platform: "darwin",
        defaultSocketPath: path.join(tmpDir, "other-default.sock"),
        extraCandidates: []
      }
    );
    assert.equal(missingRes.running, false);
    assert.equal(missingRes.hcInstalled, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildInstallHerdrCoreCommand returns platform-specific install commands", () => {
  assert.ok(buildInstallHerdrCoreCommand("darwin").includes("install.sh"));
  assert.ok(buildInstallHerdrCoreCommand("linux").includes("hc server start"));
  assert.ok(buildInstallHerdrCoreCommand("win32").includes("install.ps1"));
});
