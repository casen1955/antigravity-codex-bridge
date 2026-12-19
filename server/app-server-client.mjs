import { spawn as defaultSpawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export const SUPPORTED_SERVER_REQUEST_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
  "execCommandApproval",
  "applyPatchApproval",
]);

export const OPT_OUT_NOTIFICATION_METHODS = [
  "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/plan/delta",
  "remoteControl/status/changed",
  "skills/changed",
  "thread/sample/textDelta",
  "app/list/updated",
  "account/rateLimits/updated",
];

const DEFAULT_CLIENT_INFO = {
  name: "antigravity-codex-bridge",
  title: "Antigravity Codex Bridge",
  version: "0.4.0",
};

const MAX_STDERR_LINES = 50;
const DEFAULT_RPC_TIMEOUT_MS = 30000;

export function createAppServerClient(options) {
  const {
    locator,
    onNotification = () => {},
    onServerRequest = () => {},
    onDisconnect = () => {},
    spawnFn = defaultSpawn,
    clientInfo = DEFAULT_CLIENT_INFO,
    rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    log = (msg) => process.stderr.write(`[codex-bridge] ${msg}\n`),
  } = options;

  let child = null;
  let codexPath = null;
  let serverInfo = null;
  let connected = false;
  let closing = false;
  let connectPromise = null;
  let nextId = 1;
  const pendingRpc = new Map(); // id -> { resolve, reject, timer }
  let stderrTail = [];

  function pushStderr(chunk) {
    const lines = chunk.toString("utf8").split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      stderrTail.push(line);
      if (stderrTail.length > MAX_STDERR_LINES) {
        stderrTail.shift();
      }
    }
  }

  function writeLine(targetChild, obj) {
    if (!targetChild || !targetChild.stdin || targetChild.stdin.destroyed || targetChild.stdin.writableEnded) {
      throw new Error("codex app-server stdin is not writable");
    }
    targetChild.stdin.write(JSON.stringify(obj) + "\n", "utf8");
  }

  function sendServerResponse(rpcId, result) {
    if (!child || !connected) {
      throw new Error("Cannot respond to server request: codex app-server is not connected");
    }
    writeLine(child, { id: rpcId, result });
  }

  function sendServerError(rpcId, code, message) {
    if (!child || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) return;
    try {
      writeLine(child, { id: rpcId, error: { code, message } });
    } catch {
      // Ignore write error if process already exited
    }
  }

  function sendRawRequest(targetChild, method, params, timeoutMs = rpcTimeoutMs) {
    const id = nextId;
    nextId += 1;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new Error(`codex app-server RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      pendingRpc.set(id, { resolve, reject, timer });

      try {
        const msg = params === undefined ? { id, method } : { id, method, params };
        writeLine(targetChild, msg);
      } catch (err) {
        clearTimeout(timer);
        pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  function handleIncomingLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (err) {
      log(`Ignoring invalid JSON line from codex app-server: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    // Server-initiated request: has both id and method
    if (msg.id !== undefined && msg.method !== undefined) {
      if (SUPPORTED_SERVER_REQUEST_METHODS.has(msg.method)) {
        try {
          onServerRequest(msg.id, msg.method, msg.params ?? {});
        } catch (err) {
          sendServerError(
            msg.id,
            -32603,
            `Bridge handler error for ${msg.method}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      } else {
        sendServerError(msg.id, -32601, `Unsupported server request in codex-bridge: ${msg.method}`);
      }
      return;
    }

    // Response to our request
    if (msg.id !== undefined) {
      const entry = pendingRpc.get(msg.id);
      if (!entry) return;
      pendingRpc.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const errMsg = msg.error.message || JSON.stringify(msg.error);
        const err = new Error(`Codex RPC error (${msg.error.code ?? "unknown"}): ${errMsg}`);
        err.rpcError = msg.error;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Server notification
    if (msg.method !== undefined) {
      try {
        onNotification(msg.method, msg.params ?? {});
      } catch (err) {
        log(`Error handling notification ${msg.method}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  function handleChildTermination(targetChild, reason) {
    if (child !== targetChild) return;
    const wasClosing = closing;
    child = null;
    connected = false;
    serverInfo = null;
    connectPromise = null;

    const tail = stderrTail.slice(-10).join(" | ");
    const fullReason = tail ? `${reason} [stderr: ${tail}]` : reason;

    for (const [id, entry] of pendingRpc.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(fullReason));
      pendingRpc.delete(id);
    }

    if (!wasClosing) {
      locator.invalidate();
      onDisconnect(fullReason);
    }
  }

  async function connectInternal() {
    closing = false;
    stderrTail = [];
    const resolvedPath = locator.resolve();
    codexPath = resolvedPath;

    let spawned;
    try {
      spawned = spawnFn(resolvedPath, ["app-server", "--stdio"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      locator.invalidate();
      codexPath = null;
      throw err;
    }
    child = spawned;

    let terminated = false;
    const terminateOnce = (reason) => {
      if (terminated) return;
      terminated = true;
      handleChildTermination(spawned, reason);
    };

    const decoder = new StringDecoder("utf8");
    let stdoutBuf = "";

    spawned.stdout.on("data", (chunk) => {
      stdoutBuf += decoder.write(chunk);
      let idx;
      while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (line) handleIncomingLine(line);
      }
    });

    spawned.stdout.on("end", () => {
      stdoutBuf += decoder.end();
      const tail = stdoutBuf.trim();
      stdoutBuf = "";
      if (tail) handleIncomingLine(tail);
    });

    spawned.stderr.on("data", pushStderr);
    spawned.stdin.on("error", () => {
      // Handled via close/error events
    });

    spawned.on("error", (err) => {
      terminateOnce(`codex app-server spawn error: ${err.message}`);
    });

    spawned.on("close", (code, signal) => {
      terminateOnce(
        `codex app-server exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`
      );
    });

    let initResult;
    try {
      initResult = await sendRawRequest(spawned, "initialize", {
        clientInfo,
        capabilities: {
          experimentalApi: false,
          optOutNotificationMethods: OPT_OUT_NOTIFICATION_METHODS,
        },
      });
      writeLine(spawned, { method: "initialized" });
    } catch (err) {
      if (child === spawned) {
        child = null;
      }
      connected = false;
      serverInfo = null;
      try {
        spawned.kill();
      } catch {
        // ignore
      }
      throw err;
    }

    serverInfo = initResult;
    connected = true;
    return initResult;
  }

  async function ensureConnected() {
    if (connected && child) {
      return serverInfo;
    }
    if (!connectPromise) {
      connectPromise = connectInternal().catch((err) => {
        connectPromise = null;
        throw err;
      });
    }
    return connectPromise;
  }

  async function request(method, params, timeoutMs) {
    await ensureConnected();
    return sendRawRequest(child, method, params, timeoutMs);
  }

  function getStatus() {
    return {
      connected,
      codexPath: codexPath || locator.getCachedPath(),
      serverInfo,
      stderrTail: stderrTail.slice(-10),
    };
  }

  async function close() {
    closing = true;
    const target = child;
    if (!target) {
      connected = false;
      connectPromise = null;
      return;
    }

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolve();
      };

      const killTimer = setTimeout(() => {
        try {
          target.kill();
        } catch {
          // ignore
        }
        finish();
      }, 1500);
      if (typeof killTimer.unref === "function") killTimer.unref();

      target.once("close", finish);
      try {
        if (target.stdin && !target.stdin.destroyed) {
          target.stdin.end();
        } else {
          target.kill();
        }
      } catch {
        try {
          target.kill();
        } catch {
          // ignore
        }
        finish();
      }
    });

    child = null;
    connected = false;
    serverInfo = null;
    connectPromise = null;
    closing = false;
  }

  return {
    ensureConnected,
    request,
    sendServerResponse,
    sendServerError,
    getStatus,
    close,
  };
}
