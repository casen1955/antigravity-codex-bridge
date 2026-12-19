import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { createMcpServer } from "../mcp-protocol.mjs";

function collectNdjson(stream) {
  const messages = [];
  let buf = "";
  const waiters = [];
  stream.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      messages.push(JSON.parse(line));
      while (waiters.length > 0 && messages.length >= waiters[0].count) {
        waiters.shift().resolve();
      }
    }
  });
  return {
    messages,
    waitForCount(count, timeoutMs = 2000) {
      if (messages.length >= count) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${count} messages (got ${messages.length})`)), timeoutMs);
        waiters.push({
          count,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      });
    },
  };
}

function collectContentLength(stream) {
  const messages = [];
  let buf = Buffer.alloc(0);
  const waiters = [];
  stream.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = buf.slice(0, headerEnd).toString("ascii");
      const m = /content-length:\s*(\d+)/i.exec(header);
      if (!m) throw new Error("Missing Content-Length header: " + header);
      const len = Number.parseInt(m[1], 10);
      const total = headerEnd + 4 + len;
      if (buf.length < total) break;
      const body = buf.slice(headerEnd + 4, total).toString("utf8");
      buf = buf.slice(total);
      messages.push(JSON.parse(body));
      while (waiters.length > 0 && messages.length >= waiters[0].count) {
        waiters.shift().resolve();
      }
    }
  });
  return {
    messages,
    waitForCount(count, timeoutMs = 2000) {
      if (messages.length >= count) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${count} framed messages`)), timeoutMs);
        waiters.push({
          count,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        });
      });
    },
  };
}

test("handles NDJSON initialize, notifications/initialized, ping, and tools/list", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const out = collectNdjson(output);

  const server = createMcpServer({
    name: "codex-bridge",
    version: "0.1.0",
    tools: [
      {
        name: "codex_health",
        description: "Check health",
        inputSchema: { type: "object", properties: {} },
      },
    ],
    callTool: async () => ({ ok: true }),
    input,
    output,
  });
  server.start();

  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }) + "\n");

  await out.waitForCount(3);
  assert.equal(out.messages[0].id, 1);
  assert.equal(out.messages[0].result.protocolVersion, "2025-03-26");
  assert.deepEqual(out.messages[0].result.serverInfo, { name: "codex-bridge", version: "0.1.0" });
  assert.deepEqual(out.messages[0].result.capabilities, { tools: {} });
  assert.deepEqual(out.messages[1], { jsonrpc: "2.0", id: 2, result: {} });
  assert.equal(out.messages[2].id, 3);
  assert.equal(out.messages[2].result.tools.length, 1);
  assert.equal(out.messages[2].result.tools[0].name, "codex_health");
  await server.stop();
});

test("handles multi-byte UTF-8 CJK text split mid-character across chunks and multiple NDJSON lines in one chunk", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const out = collectNdjson(output);
  const seenPrompts = [];

  const server = createMcpServer({
    name: "codex-bridge",
    version: "0.1.0",
    tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }],
    callTool: async (_name, args) => {
      seenPrompts.push(args.text);
      return { echoed: args.text };
    },
    input,
    output,
  });
  server.start();

  const line1 = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text: "你好世界，驾驶Codex执行任务！" } } }) + "\n";
  const line2 = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { text: "第二条中文消息" } } }) + "\n";
  const combined = Buffer.from(line1 + line2, "utf8");

  // Split right inside a 3-byte UTF-8 Chinese character in line1
  const textPos = combined.indexOf(Buffer.from("你", "utf8"));
  input.write(combined.subarray(0, textPos + 1));
  input.write(combined.subarray(textPos + 1));

  await out.waitForCount(2);
  assert.deepEqual(seenPrompts, ["你好世界，驾驶Codex执行任务！", "第二条中文消息"]);
  assert.equal(JSON.parse(out.messages[0].result.content[0].text).echoed, "你好世界，驾驶Codex执行任务！");
  assert.equal(JSON.parse(out.messages[1].result.content[0].text).echoed, "第二条中文消息");
  await server.stop();
});

test("auto-detects Content-Length framing and replies with matching Content-Length frames", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const out = collectContentLength(output);

  const server = createMcpServer({
    name: "codex-bridge",
    version: "0.1.0",
    tools: [],
    callTool: async () => ({}),
    input,
    output,
  });
  server.start();

  const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "cl-1", method: "ping" }), "utf8");
  input.write(`Content-Length: ${payload.length}\r\n\r\n`);
  input.write(payload);

  await out.waitForCount(1);
  assert.deepEqual(out.messages[0], { jsonrpc: "2.0", id: "cl-1", result: {} });
  await server.stop();
});

test("formats tool results as JSON text and converts thrown errors to isError: true", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const out = collectNdjson(output);

  const server = createMcpServer({
    name: "codex-bridge",
    version: "0.1.0",
    tools: [{ name: "fail_tool", description: "Fail", inputSchema: { type: "object" } }],
    callTool: async (name) => {
      if (name === "fail_tool") throw new Error("boom: cwd missing");
      return { ok: true };
    },
    input,
    output,
  });
  server.start();

  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fail_tool", arguments: {} } }) + "\n");
  await out.waitForCount(1);
  assert.equal(out.messages[0].id, 1);
  assert.equal(out.messages[0].result.isError, true);
  assert.match(out.messages[0].result.content[0].text, /boom: cwd missing/);
  await server.stop();
});

test("emits notifications/progress when _meta.progressToken is supplied and ignores when absent", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const out = collectNdjson(output);

  const server = createMcpServer({
    name: "codex-bridge",
    version: "0.1.0",
    tools: [{ name: "work", description: "Work", inputSchema: { type: "object" } }],
    callTool: async (_name, _args, ctx) => {
      ctx.reportProgress(1, 2, "running step 1");
      return { done: true };
    },
    input,
    output,
  });
  server.start();

  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "work", arguments: {}, _meta: { progressToken: "tok-99" } } }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "work", arguments: {} } }) + "\n");

  await out.waitForCount(3);
  const progressMsg = out.messages.find((m) => m.method === "notifications/progress");
  assert.ok(progressMsg);
  assert.deepEqual(progressMsg.params, { progressToken: "tok-99", progress: 1, total: 2, message: "running step 1" });
  assert.equal(out.messages.filter((m) => m.method === "notifications/progress").length, 1);
  await server.stop();
});

test("propagates notifications/cancelled to AbortSignal during in-flight tools/call", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const out = collectNdjson(output);
  let aborted = false;

  const server = createMcpServer({
    name: "codex-bridge",
    version: "0.1.0",
    tools: [{ name: "slow", description: "Slow", inputSchema: { type: "object" } }],
    callTool: async (_name, _args, ctx) => {
      await new Promise((resolve) => {
        ctx.signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        }, { once: true });
      });
      return { status: "cancelled" };
    },
    input,
    output,
  });
  server.start();

  input.write(JSON.stringify({ jsonrpc: "2.0", id: 42, method: "tools/call", params: { name: "slow", arguments: {} } }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 42, reason: "user stop" } }) + "\n");

  await out.waitForCount(1);
  assert.equal(aborted, true);
  assert.equal(out.messages[0].id, 42);
  await server.stop();
});

test("returns -32700 parse error on malformed NDJSON line and keeps serving subsequent messages", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const out = collectNdjson(output);

  const server = createMcpServer({
    name: "codex-bridge",
    version: "0.1.0",
    tools: [],
    callTool: async () => ({}),
    input,
    output,
  });
  server.start();

  input.write("{not-valid-json\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }) + "\n");

  await out.waitForCount(2);
  assert.equal(out.messages[0].error.code, -32700);
  assert.deepEqual(out.messages[1], { jsonrpc: "2.0", id: 7, result: {} });
  await server.stop();
});

test("invokes onShutdown exactly once when input stream hits EOF", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let shutdownCount = 0;

  const server = createMcpServer({
    name: "codex-bridge",
    version: "0.1.0",
    tools: [],
    callTool: async () => ({}),
    onShutdown: async () => {
      shutdownCount += 1;
    },
    input,
    output,
  });
  server.start();

  input.end();
  await new Promise((r) => setTimeout(r, 30));
  await server.stop();
  assert.equal(shutdownCount, 1);
});

test("detects Content-Length framing even when Content-Type header precedes Content-Length", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const out = collectContentLength(output);

  const server = createMcpServer({
    name: "codex-bridge",
    version: "0.1.0",
    tools: [],
    callTool: async () => ({}),
    input,
    output,
  });
  server.start();

  const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: "ct-1", method: "ping" }), "utf8");
  input.write(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${payload.length}\r\n\r\n`);
  input.write(payload);

  await out.waitForCount(1);
  assert.deepEqual(out.messages[0], { jsonrpc: "2.0", id: "ct-1", result: {} });
  await server.stop();
});

test("does not write tool responses to output after shutdown starts on EOF", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let writesAfterEnd = 0;
  let ended = false;
  const origWrite = output.write.bind(output);
  output.write = (...args) => {
    if (ended) writesAfterEnd += 1;
    return origWrite(...args);
  };

  let releaseTool;
  const server = createMcpServer({
    name: "codex-bridge",
    version: "0.1.0",
    tools: [{ name: "slow", description: "Slow", inputSchema: { type: "object" } }],
    callTool: async () => new Promise((resolve) => {
      releaseTool = () => resolve({ ok: true });
    }),
    input,
    output,
  });
  server.start();

  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "slow", arguments: {} } }) + "\n");
  ended = true;
  input.end();
  await new Promise((r) => setTimeout(r, 20));
  releaseTool();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(writesAfterEnd, 0);
  await server.stop();
});

test("serializes tools/call JSON results compactly without pretty-print indentation", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const out = collectNdjson(output);

  const server = createMcpServer({
    name: "codex-bridge",
    version: "0.2.0",
    tools: [
      { name: "ok_tool", description: "Ok", inputSchema: { type: "object" } },
      { name: "err_tool", description: "Err", inputSchema: { type: "object" } },
    ],
    callTool: async (name) => {
      if (name === "err_tool") throw new Error("compact error");
      return { thread_id: "t1", nested: { a: 1, b: [2, 3] } };
    },
    input,
    output,
  });
  server.start();

  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ok_tool", arguments: {} } }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "err_tool", arguments: {} } }) + "\n");

  await out.waitForCount(2);
  const okText = out.messages[0].result.content[0].text;
  const errText = out.messages[1].result.content[0].text;
  assert.equal(okText.includes("\n"), false, "compact JSON must not contain pretty-print newlines");
  assert.equal(errText.includes("\n"), false, "compact error JSON must not contain pretty-print newlines");
  assert.deepEqual(JSON.parse(okText), { thread_id: "t1", nested: { a: 1, b: [2, 3] } });
  assert.deepEqual(JSON.parse(errText), { error: "compact error" });
  await server.stop();
});

test("invokes onInitialized callback once upon notifications/initialized without crashing on errors", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const out = collectNdjson(output);
  let initCalls = 0;

  const server = createMcpServer({
    name: "codex-bridge",
    version: "0.3.0",
    tools: [],
    callTool: async () => ({}),
    onInitialized: async () => {
      initCalls += 1;
      throw new Error("simulated prewarm failure");
    },
    input,
    output,
    log: () => {},
  });
  server.start();

  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");

  await out.waitForCount(1);
  assert.equal(initCalls, 1);
  assert.deepEqual(out.messages[0], { jsonrpc: "2.0", id: 1, result: {} });
  await server.stop();
});

test("distinguishes numeric id 1 from string id '1' during cancellation and rejects duplicate in-flight ids", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const out = collectNdjson(output);
  const aborted = [];
  const resolvers = new Map();

  const server = createMcpServer({
    name: "codex-bridge",
    version: "0.4.0",
    tools: [{ name: "hold", description: "Hold", inputSchema: { type: "object" } }],
    callTool: (_name, _args, ctx) =>
      new Promise((resolve) => {
        const tag = `${typeof ctx.requestId}:${ctx.requestId}`;
        ctx.signal.addEventListener("abort", () => {
          aborted.push(tag);
          resolve({ cancelled: tag });
        }, { once: true });
        resolvers.set(tag, () => resolve({ ok: tag }));
      }),
    input,
    output,
  });
  server.start();

  // Launch numeric 1 and string "1" concurrently
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hold", arguments: {} } }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: "1", method: "tools/call", params: { name: "hold", arguments: {} } }) + "\n");
  // Duplicate in-flight numeric 1 must be rejected cleanly
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hold", arguments: {} } }) + "\n");
  // Cancel ONLY string "1"
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "1" } }) + "\n");

  await out.waitForCount(2);
  assert.deepEqual(aborted, ["string:1"]);
  resolvers.get("number:1")();
  await out.waitForCount(3);
  const numResp = out.messages.find((m) => m.id === 1 && m.result);
  assert.equal(JSON.parse(numResp.result.content[0].text).ok, "number:1");
  await server.stop();
});
