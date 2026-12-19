import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { compareVersions, createCodexLocator } from "../codex-locator.mjs";

const winPath = path.win32;

test("compareVersions orders dotted numeric versions accurately", () => {
  assert.ok(compareVersions("26.1212.2500.0", "26.1209.5187.0") > 0);
  assert.ok(compareVersions("26.1209.5187.0", "26.1212.2500.0") < 0);
  assert.equal(compareVersions("26.1212.2500.0", "26.1212.2500.0"), 0);
  assert.ok(compareVersions("10.0.0", "2.9.9") > 0);
});

test("prefers CODEX_BRIDGE_BIN when set and exists", () => {
  const overridePath = "C:\\custom\\codex.exe";
  const locator = createCodexLocator({
    env: { CODEX_BRIDGE_BIN: overridePath, CODEX_CLI_PATH: "C:\\other\\codex.exe" },
    existsSync: (p) => p === overridePath,
    execFileSync: () => {
      throw new Error("should not invoke shell when override matches");
    },
  });

  assert.equal(locator.resolve(), overridePath);
  assert.equal(locator.getCachedPath(), overridePath);
});

test("throws immediately when CODEX_BRIDGE_BIN is set but missing", () => {
  const locator = createCodexLocator({
    env: { CODEX_BRIDGE_BIN: "C:\\missing\\codex.exe", CODEX_CLI_PATH: "C:\\fallback\\codex.exe" },
    existsSync: (p) => p === "C:\\fallback\\codex.exe",
    execFileSync: () => "",
  });

  assert.throws(() => locator.resolve(), /CODEX_BRIDGE_BIN/);
});

test("falls back to CODEX_CLI_PATH when CODEX_BRIDGE_BIN is unset", () => {
  const cliPath = "C:\\Users\\alice\\codex.exe";
  const locator = createCodexLocator({
    env: { CODEX_CLI_PATH: cliPath },
    platform: "win32",
    existsSync: (p) => p === cliPath,
    execFileSync: () => {
      throw new Error("should not probe Appx when CODEX_CLI_PATH exists");
    },
  });

  assert.equal(locator.resolve(), cliPath);
});

test("selects highest MSIX OpenAI.Codex version with an existing codex.exe", () => {
  const oldExe = winPath.join("C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.5187.0", "app", "resources", "codex.exe");
  const curExe = winPath.join("C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.2500.0", "app", "resources", "codex.exe");
  const brokenNewRoot = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.0.0";

  const existing = new Set([oldExe, curExe]);
  const locator = createCodexLocator({
    env: {},
    platform: "win32",
    existsSync: (p) => existing.has(p),
    execFileSync: (file) => {
      if (file.toLowerCase().includes("powershell")) {
        return JSON.stringify([
          { Version: "26.1209.5187.0", InstallLocation: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.5187.0" },
          { Version: "26.1215.0.0", InstallLocation: brokenNewRoot },
          { Version: "26.1212.2500.0", InstallLocation: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.2500.0" },
        ]);
      }
      throw new Error("unexpected command: " + file);
    },
  });

  assert.equal(locator.resolve(), curExe);
});

test("re-resolves automatically when cached path disappears after MSIX auto-update", () => {
  const v1 = winPath.join("C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.5187.0", "app", "resources", "codex.exe");
  const v2 = winPath.join("C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.2500.0", "app", "resources", "codex.exe");
  let active = v1;
  let psCalls = 0;

  const locator = createCodexLocator({
    env: {},
    platform: "win32",
    existsSync: (p) => p === active,
    execFileSync: (file) => {
      if (file.toLowerCase().includes("powershell")) {
        psCalls += 1;
        return JSON.stringify(
          active === v1
            ? { Version: "26.1209.5187.0", InstallLocation: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.5187.0" }
            : { Version: "26.1212.2500.0", InstallLocation: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.2500.0" }
        );
      }
      throw new Error("unexpected command: " + file);
    },
  });

  assert.equal(locator.resolve(), v1);
  assert.equal(locator.resolve(), v1);
  assert.equal(psCalls, 1, "cached result should avoid repeated PowerShell calls");

  // Simulate background Store update replacing v1 with v2
  active = v2;
  assert.equal(locator.resolve(), v2);
  assert.equal(psCalls, 2);
});

test("falls back to PATH directly without spawning where.exe and ignores current working directory", () => {
  const pathExe = "C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.exe";
  let shellCalls = 0;
  const locator = createCodexLocator({
    env: { PATH: "C:\\Users\\alice\\AppData\\Roaming\\npm" },
    platform: "win32",
    existsSync: (p) => p === pathExe,
    execFileSync: (file) => {
      if (file.toLowerCase().includes("powershell")) return "";
      shellCalls += 1;
      throw new Error("should not invoke where.exe: " + file);
    },
  });

  assert.equal(locator.resolve(), pathExe);
  assert.equal(shellCalls, 0);
});

test("prefers codex.exe over extensionless POSIX npm shim on Windows PATH and skips relative PATH entries", () => {
  const posixShim = "C:\\Users\\alice\\AppData\\Roaming\\npm\\codex";
  const winExe = "C:\\tools\\codex.exe";
  const cwdTrap = path.resolve(".", "codex.exe");
  const existing = new Set([posixShim, winExe, cwdTrap]);
  const locator = createCodexLocator({
    env: { PATH: `.;C:\\Users\\alice\\AppData\\Roaming\\npm;C:\\tools` },
    platform: "win32",
    existsSync: (p) => existing.has(p),
    execFileSync: (file) => {
      if (file.toLowerCase().includes("powershell")) return "";
      throw new Error("unexpected shell call: " + file);
    },
  });

  assert.equal(locator.resolve(), winExe);
});

test("resolves codex on POSIX PATH (macOS/Linux)", () => {
  const posixBin = "/usr/local/bin/codex";
  const locator = createCodexLocator({
    env: { PATH: ".:/opt/empty:/usr/local/bin" },
    platform: "linux",
    existsSync: (p) => p === posixBin,
    execFileSync: () => {
      throw new Error("should not invoke shell on POSIX PATH lookup");
    },
  });

  assert.equal(locator.resolve(), posixBin);
});

test("throws actionable error listing checked sources when nothing is found", () => {
  const locator = createCodexLocator({
    env: {},
    platform: "win32",
    existsSync: () => false,
    execFileSync: () => {
      throw new Error("not found");
    },
  });

  assert.throws(
    () => locator.resolve(),
    (err) =>
      err instanceof Error &&
      /CODEX_BRIDGE_BIN/.test(err.message) &&
      /OpenAI\.Codex/.test(err.message) &&
      /PATH/.test(err.message)
  );
});

test("uses ~/.codex/config.toml CODEX_CLI_PATH fast-path before invoking PowerShell", () => {
  const fastExe = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1212.2500.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe";
  let shellInvoked = false;
  const locator = createCodexLocator({
    env: { USERPROFILE: "C:\\Users\\alice" },
    platform: "win32",
    existsSync: (p) => p === fastExe || p.endsWith("config.toml"),
    readFileSync: () => `model = "gpt-6.3-astra"\nCODEX_CLI_PATH = '${fastExe}'\n`,
    execFileSync: () => {
      shellInvoked = true;
      throw new Error("PowerShell should not be invoked when config.toml path exists");
    },
  });

  assert.equal(locator.resolve(), fastExe);
  assert.equal(shellInvoked, false);
});

test("falls back from stale config.toml CODEX_CLI_PATH to PowerShell MSIX lookup", () => {
  const staleExe = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1209.0.0\\app\\resources\\codex.exe";
  const freshExe = winPath.join("C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.0.0", "app", "resources", "codex.exe");
  const locator = createCodexLocator({
    env: { USERPROFILE: "C:\\Users\\alice" },
    platform: "win32",
    existsSync: (p) => p === freshExe || p.endsWith("config.toml"),
    readFileSync: () => `CODEX_CLI_PATH = "${staleExe.replace(/\\/g, "\\\\")}"\n`,
    execFileSync: (file) => {
      if (file.toLowerCase().includes("powershell")) {
        return JSON.stringify({ Version: "26.1218.0.0", InstallLocation: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.0.0" });
      }
      return "";
    },
  });

  assert.equal(locator.resolve(), freshExe);
});
