const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const MAX_FRAME_BYTES = 32 * 1024 * 1024;

function requestKey(id) {
  return `${typeof id}:${String(id)}`;
}

export function createMcpServer(options) {
  const {
    name,
    version,
    tools = [],
    callTool,
    onInitialized = null,
    onShutdown = null,
    input = process.stdin,
    output = process.stdout,
    log = (msg) => process.stderr.write(`[codex-bridge] ${msg}\n`),
  } = options;

  let framingMode = null; // "ndjson" | "content-length"
  let buffer = Buffer.alloc(0);
  let started = false;
  let initializedNotified = false;
  let shutdownPromise = null;
  const activeRequests = new Map(); // String(id) -> AbortController

  function writeFrame(payload) {
    if (shutdownPromise !== null || output.destroyed || output.writableEnded) {
      return;
    }
    const json = JSON.stringify(payload);
    if (framingMode === "content-length") {
      const body = Buffer.from(json, "utf8");
      const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
      output.write(Buffer.concat([header, body]));
    } else {
      output.write(json + "\n", "utf8");
    }
  }

  function sendResult(id, result) {
    writeFrame({ jsonrpc: "2.0", id, result });
  }

  function sendError(id, code, message, data) {
    const error = data === undefined ? { code, message } : { code, message, data };
    writeFrame({ jsonrpc: "2.0", id: id ?? null, error });
  }

  function sendNotification(method, params) {
    writeFrame(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== "object") {
      sendError(null, -32600, "Invalid JSON-RPC request");
      return;
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined;

    if (method === "notifications/initialized") {
      if (!initializedNotified && typeof onInitialized === "function") {
        initializedNotified = true;
        try {
          Promise.resolve(onInitialized()).catch((err) => {
            log(`onInitialized warning: ${err instanceof Error ? err.message : String(err)}`);
          });
        } catch (err) {
          log(`onInitialized warning: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return;
    }

    if (method === "notifications/cancelled") {
      const targetId = params?.requestId;
      if (targetId !== undefined && targetId !== null) {
        const controller = activeRequests.get(requestKey(targetId));
        if (controller) {
          controller.abort(new Error(params?.reason || "Request cancelled by client"));
        }
      }
      return;
    }

    if (isNotification) {
      return;
    }

    if (method === "initialize") {
      const clientVersion =
        typeof params?.protocolVersion === "string" && params.protocolVersion.trim()
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      sendResult(id, {
        protocolVersion: clientVersion,
        capabilities: { tools: {} },
        serverInfo: { name, version },
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      const progressToken = params?._meta?.progressToken;

      if (typeof toolName !== "string" || !toolName) {
        sendError(id, -32602, "tools/call requires a non-empty string 'name'");
        return;
      }

      const key = requestKey(id);
      if (activeRequests.has(key)) {
        sendError(id, -32600, `Duplicate in-flight request id: ${String(id)}`);
        return;
      }
      const controller = new AbortController();
      activeRequests.set(key, controller);

      const reportProgress = (progress, total, message) => {
        if (progressToken === undefined || progressToken === null) return;
        const payload = { progressToken, progress };
        if (total !== undefined && total !== null) payload.total = total;
        if (message !== undefined && message !== null) payload.message = message;
        sendNotification("notifications/progress", payload);
      };

      let callPromise;
      try {
        callPromise = Promise.resolve(
          callTool(toolName, toolArgs, {
            signal: controller.signal,
            reportProgress,
            requestId: id,
          })
        );
      } catch (syncErr) {
        callPromise = Promise.reject(syncErr);
      }

      callPromise
        .then((result) => {
          const text = typeof result === "string" ? result : JSON.stringify(result);
          sendResult(id, {
            content: [{ type: "text", text }],
          });
        })
        .catch((err) => {
          const errorObj = {
            error: err instanceof Error ? err.message : String(err),
          };
          sendResult(id, {
            content: [{ type: "text", text: JSON.stringify(errorObj) }],
            isError: true,
          });
        })
        .finally(() => {
          if (activeRequests.get(key) === controller) {
            activeRequests.delete(key);
          }
        });
      return;
    }

    sendError(id, -32601, `Method not found: ${String(method)}`);
  }

  function detectFraming() {
    let offset = 0;
    while (offset < buffer.length) {
      const b = buffer[offset];
      if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) {
        offset += 1;
      } else {
        break;
      }
    }
    if (offset >= buffer.length) {
      buffer = Buffer.alloc(0);
      return false;
    }
    if (offset > 0) {
      buffer = buffer.subarray(offset);
    }

    const first = buffer[0];
    if (first === 0x7b || first === 0x5b) {
      // '{' or '['
      framingMode = "ndjson";
      return true;
    }

    const prefix = buffer.subarray(0, Math.min(buffer.length, 15)).toString("ascii").toLowerCase();
    const isPartialHeader =
      ("content-length:".startsWith(prefix) || "content-type:".startsWith(prefix)) &&
      buffer.length < 15 &&
      !buffer.includes(0x0a);
    if (isPartialHeader) {
      // Wait for more bytes to decide
      return false;
    }
    if (prefix.startsWith("content-length:") || prefix.startsWith("content-type:")) {
      framingMode = "content-length";
      return true;
    }

    framingMode = "ndjson";
    return true;
  }

  function drainBuffer() {
    if (!framingMode && !detectFraming()) {
      return;
    }

    if (framingMode === "content-length") {
      while (true) {
        const sepIdx = buffer.indexOf("\r\n\r\n");
        if (sepIdx === -1) break;
        const headerText = buffer.subarray(0, sepIdx).toString("ascii");
        const match = /content-length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buffer = buffer.subarray(sepIdx + 4);
          sendError(null, -32700, "Malformed Content-Length header");
          continue;
        }
        const contentLen = Number.parseInt(match[1], 10);
        if (!Number.isSafeInteger(contentLen) || contentLen < 0 || contentLen > MAX_FRAME_BYTES) {
          buffer = Buffer.alloc(0);
          sendError(null, -32700, `Invalid or oversized Content-Length: ${match[1]}`);
          return;
        }
        const frameEnd = sepIdx + 4 + contentLen;
        if (buffer.length < frameEnd) break;
        const bodyText = buffer.subarray(sepIdx + 4, frameEnd).toString("utf8");
        buffer = buffer.subarray(frameEnd);
        try {
          handleMessage(JSON.parse(bodyText));
        } catch (err) {
          sendError(null, -32700, `Parse error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return;
    }

    // NDJSON mode: split strictly by 0x0a byte so multi-byte UTF-8 stays intact
    while (true) {
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) break;
      const lineBuf = buffer.subarray(0, nlIdx);
      buffer = buffer.subarray(nlIdx + 1);
      const line = lineBuf.toString("utf8").trim();
      if (!line) continue;
      try {
        handleMessage(JSON.parse(line));
      } catch (err) {
        sendError(null, -32700, `Parse error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  function onData(chunk) {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    if (buffer.length + bufChunk.length > MAX_FRAME_BYTES) {
      buffer = Buffer.alloc(0);
      sendError(null, -32700, `Incoming MCP frame exceeded maximum limit (${MAX_FRAME_BYTES} bytes)`);
      return;
    }
    buffer = buffer.length === 0 ? bufChunk : Buffer.concat([buffer, bufChunk]);
    drainBuffer();
  }

  function triggerShutdown() {
    if (shutdownPromise) return shutdownPromise;
    for (const controller of activeRequests.values()) {
      controller.abort(new Error("MCP server shutting down"));
    }
    activeRequests.clear();
    shutdownPromise = Promise.resolve()
      .then(() => (onShutdown ? onShutdown() : undefined))
      .catch((err) => {
        log(`Shutdown error: ${err instanceof Error ? err.message : String(err)}`);
      });
    return shutdownPromise;
  }

  function onEnd() {
    void stop();
  }

  function onError(err) {
    log(`Input stream error: ${err instanceof Error ? err.message : String(err)}`);
    void stop();
  }

  function start() {
    if (started) return;
    started = true;
    input.on("data", onData);
    input.on("end", onEnd);
    input.on("close", onEnd);
    input.on("error", onError);
    if (typeof input.resume === "function") {
      input.resume();
    }
  }

  async function stop() {
    if (started) {
      started = false;
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", onEnd);
      input.off("error", onError);
    }
    await triggerShutdown();
  }

  return {
    start,
    stop,
  };
}
