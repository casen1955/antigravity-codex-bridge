import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync as defaultExecFileSync } from "node:child_process";

const POWERSHELL_TIMEOUT_MS = 5000;

export function compareVersions(a, b) {
  const partsA = String(a || "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const partsB = String(b || "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (partsA[i] || 0) - (partsB[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function createCodexLocator(deps = {}) {
  const env = deps.env ?? process.env;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const readFileSync = deps.readFileSync ?? fs.readFileSync;
  const execFileSync = deps.execFileSync ?? defaultExecFileSync;
  const platform = deps.platform ?? process.platform;
  const pathMod = platform === "win32" ? path.win32 : path.posix;

  let cachedPath = null;

  function probeCodexConfigToml() {
    try {
      const codexHome =
        env.CODEX_HOME?.trim() ||
        pathMod.join(env.USERPROFILE || env.HOME || os.homedir(), ".codex");
      const configPath = pathMod.join(codexHome, "config.toml");
      if (!existsSync(configPath)) return null;
      const content = String(readFileSync(configPath, "utf8") || "");
      // Match literal single-quoted or escaped double-quoted TOML CODEX_CLI_PATH
      const single = /^\s*CODEX_CLI_PATH\s*=\s*'([^'\r\n]+)'/m.exec(content);
      if (single && single[1] && existsSync(single[1])) {
        return single[1];
      }
      const dbl = /^\s*CODEX_CLI_PATH\s*=\s*"([^"\r\n]+)"/m.exec(content);
      if (dbl && dbl[1]) {
        const unescaped = dbl[1].replace(/\\\\/g, "\\");
        if (existsSync(unescaped)) {
          return unescaped;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  function probeWindowsAppx() {
    if (platform !== "win32") return null;
    try {
      const raw = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-AppxPackage OpenAI.Codex | Select-Object Version,InstallLocation | ConvertTo-Json -Compress",
        ],
        {
          encoding: "utf8",
          timeout: POWERSHELL_TIMEOUT_MS,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      const trimmed = String(raw || "").replace(/^\uFEFF/, "").trim();
      if (!trimmed) return null;
      const parsed = JSON.parse(trimmed);
      const packages = Array.isArray(parsed) ? parsed : [parsed];
      packages.sort((a, b) => compareVersions(b?.Version, a?.Version));
      for (const pkg of packages) {
        if (!pkg?.InstallLocation) continue;
        const candidate = pathMod.join(pkg.InstallLocation, "app", "resources", "codex.exe");
        if (existsSync(candidate)) {
          return candidate;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  function probePath() {
    const rawPath = env.PATH ?? env.Path ?? "";
    if (!rawPath) return null;
    const delimiter = platform === "win32" ? ";" : ":";
    const dirs = String(rawPath)
      .split(delimiter)
      .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
      .filter((d) => d && pathMod.isAbsolute(d));

    const names = platform === "win32" ? ["codex.exe"] : ["codex"];
    for (const name of names) {
      for (const dir of dirs) {
        const candidate = pathMod.join(dir, name);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
    return null;
  }

  function resolve(options = {}) {
    const forceRefresh = Boolean(options.forceRefresh);
    const overrideBin = env.CODEX_BRIDGE_BIN?.trim();
    if (overrideBin) {
      if (!existsSync(overrideBin)) {
        cachedPath = null;
        throw new Error(
          `CODEX_BRIDGE_BIN is set to "${overrideBin}", but that file does not exist.`
        );
      }
      cachedPath = overrideBin;
      return overrideBin;
    }

    if (!forceRefresh && cachedPath && existsSync(cachedPath)) {
      return cachedPath;
    }
    cachedPath = null;

    const cliPath = env.CODEX_CLI_PATH?.trim();
    if (cliPath && existsSync(cliPath)) {
      cachedPath = cliPath;
      return cliPath;
    }

    const configPathBin = probeCodexConfigToml();
    if (configPathBin) {
      cachedPath = configPathBin;
      return configPathBin;
    }

    const appxPath = probeWindowsAppx();
    if (appxPath) {
      cachedPath = appxPath;
      return appxPath;
    }

    const fromPath = probePath();
    if (fromPath) {
      cachedPath = fromPath;
      return fromPath;
    }

    throw new Error(
      "Could not locate codex executable. Checked CODEX_BRIDGE_BIN, CODEX_CLI_PATH, Windows Store OpenAI.Codex MSIX package, and PATH. Set CODEX_BRIDGE_BIN to your codex.exe path."
    );
  }

  function invalidate() {
    cachedPath = null;
  }

  function getCachedPath() {
    return cachedPath;
  }

  return {
    resolve,
    invalidate,
    getCachedPath,
  };
}
