import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createAppServerClient, OPT_OUT_NOTIFICATION_METHODS, SUPPORTED_SERVER_REQUEST_METHODS } from "../app-server-client.mjs";

const MOCK_SERVER_SCRIPT = `
let buf = "";
let gotInitialized = false;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "mock-codex/1.0", codexHome: "C:\\\\mock", receivedOptOut: msg.params?.capabilities?.optOutNotificationMethods || [] } }) + "\\n");
    } else if (msg.method === "initialized") {
      gotInitialized = true;
    } else if (msg.method === "echo") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { gotInitialized, echo: msg.params } }) + "\\n");
    } else if (msg.method === "fail_rpc") {
      process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32000, message: "bad thread" } }) + "\\n");
    } else if (msg.method === "large_cjk") {
      const payload = JSON.stringify({ id: msg.id, result: { text: "中文测试".repeat(25000) } }) + "\\n";
      const bytes = Buffer.from(payload, "utf8");
      // Intentionally split right in the middle of a multi-byte UTF-8 sequence
      const cut = 40;
      process.stdout.write(bytes.subarray(0, cut));
      setTimeout(() => process.stdout.write(bytes.subarray(cut)), 10);
    } else if (msg.method === "trigger_approval") {
      process.stdout.write(JSON.stringify({ id: "srv-1", method: "item/commandExecution/requestApproval", params: { threadId: "t1", turnId: "u1", command: "curl x" } }) + "\\n");
      process.stdout.write(JSON.stringify({ id: msg.id, result: { triggered: true } }) + "\\n");
    } else if (msg.method === "trigger_unsupported") {
      process.stdout.write(JSON.stringify({ id: "srv-bad", method: "attestation/generate", params: {} }) + "\\n");
      process.stdout.write(JSON.stringify({ id: msg.id, result: { triggered: true } }) + "\\n");
    } else if (msg.method === "crash_now") {
      process.stderr.write("fatal: simulated crash line 1\\nfatal: simulated crash line 2\\n");
      setTimeout(() => process.exit(42), 20);
    } else if (msg.id === "srv-1" || msg.id === "srv-bad") {
      process.stdout.write(JSON.stringify({ method: "mock/serverResponseEcho", params: msg }) + "\\n");
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;

function createMockHarness(extra = {}) {
  let spawnCount = 0;
  let invalidateCount = 0;
  const notifications = [];
  const serverRequests = [];
  const disconnects = [];

  const locator = {
    resolve: () => "C:\\mock\\codex.exe",
    invalidate: () => {
      invalidateCount += 1;
    },
    getCachedPath: () => "C:\\mock\\codex.exe",
  };

  const client = createAppServerClient({
    locator,
    spawnFn: () => {
      spawnCount += 1;
      return spawn(process.execPath, ["-e", MOCK_SERVER_SCRIPT], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    },
    onNotification: (method, params) => notifications.push({ method, params }),
    onServerRequest: (rpcId, method, params) => serverRequests.push({ rpcId, method, params }),
    onDisconnect: (reason) => disconnects.push(reason),
    log: () => {},
    ...extra,
  });

  return {
    client,
    notifications,
    serverRequests,
    disconnects,
    getSpawnCount: () => spawnCount,
    getInvalidateCount: () => invalidateCount,
  };
}

test("lazily spawns once under concurrent ensureConnected() calls and completes initialize -> initialized handshake", async () => {
  const h = createMockHarness();
  assert.equal(h.getSpawnCount(), 0);

  const [info1, info2] = await Promise.all([h.client.ensureConnected(), h.client.ensureConnected()]);
  assert.equal(h.getSpawnCount(), 1);
  assert.equal(info1.userAgent, "mock-codex/1.0");
  assert.equal(info2.userAgent, "mock-codex/1.0");
  assert.ok(Array.isArray(OPT_OUT_NOTIFICATION_METHODS) && OPT_OUT_NOTIFICATION_METHODS.includes("item/reasoning/textDelta"));
  assert.deepEqual(info1.receivedOptOut, OPT_OUT_NOTIFICATION_METHODS);

  const echo = await h.client.request("echo", { hello: "world" });
  assert.equal(echo.gotInitialized, true);
  assert.deepEqual(echo.echo, { hello: "world" });
  await h.client.close();
});

test("correlates concurrent RPC responses and propagates JSON-RPC error objects", async () => {
  const h = createMockHarness();
  const [a, b] = await Promise.all([
    h.client.request("echo", { n: 1 }),
    h.client.request("echo", { n: 2 }),
  ]);
  assert.deepEqual(a.echo, { n: 1 });
  assert.deepEqual(b.echo, { n: 2 });

  await assert.rejects(() => h.client.request("fail_rpc", {}), /bad thread/);
  await h.client.close();
});

test("handles large (>80 KB) NDJSON lines and split UTF-8 CJK characters from child stdout", async () => {
  const h = createMockHarness();
  const res = await h.client.request("large_cjk", {});
  assert.equal(res.text.length, 4 * 25000);
  assert.ok(res.text.startsWith("中文测试"));
  assert.ok(res.text.endsWith("中文测试"));
  await h.client.close();
});

test("routes supported ServerRequest to onServerRequest and delivers sendServerResponse", async () => {
  assert.ok(SUPPORTED_SERVER_REQUEST_METHODS.has("item/commandExecution/requestApproval"));
  const h = createMockHarness();
  await h.client.request("trigger_approval", {});
  assert.equal(h.serverRequests.length, 1);
  assert.equal(h.serverRequests[0].rpcId, "srv-1");
  assert.equal(h.serverRequests[0].method, "item/commandExecution/requestApproval");

  h.client.sendServerResponse("srv-1", { decision: "accept" });
  await new Promise((r) => setTimeout(r, 60));
  const echoed = h.notifications.find((n) => n.method === "mock/serverResponseEcho" && n.params.id === "srv-1");
  assert.ok(echoed);
  assert.deepEqual(echoed.params.result, { decision: "accept" });
  await h.client.close();
});

test("immediately replies -32601 error to unsupported ServerRequest methods without invoking onServerRequest", async () => {
  const h = createMockHarness();
  await h.client.request("trigger_unsupported", {});
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(h.serverRequests.length, 0);
  const echoed = h.notifications.find((n) => n.method === "mock/serverResponseEcho" && n.params.id === "srv-bad");
  assert.ok(echoed);
  assert.equal(echoed.params.error.code, -32601);
  await h.client.close();
});

test("recovers from unexpected child crash: rejects in-flight RPC with stderr tail, calls onDisconnect, invalidates locator, and respawns cleanly", async () => {
  const h = createMockHarness();
  await h.client.ensureConnected();

  await assert.rejects(
    () => h.client.request("crash_now", {}),
    (err) => err instanceof Error && /exited|crash/i.test(err.message) && /simulated crash line 2/.test(err.message)
  );
  assert.equal(h.disconnects.length, 1);
  assert.match(h.disconnects[0], /simulated crash line 2/);
  assert.ok(h.getInvalidateCount() >= 1);
  assert.equal(h.client.getStatus().connected, false);

  // Next request auto-respawns cleanly
  const res = await h.client.request("echo", { recovered: true });
  assert.equal(h.getSpawnCount(), 2);
  assert.deepEqual(res.echo, { recovered: true });
  await h.client.close();
});

test("close() terminates child cleanly and updates status", async () => {
  const h = createMockHarness();
  await h.client.ensureConnected();
  assert.equal(h.client.getStatus().connected, true);
  await h.client.close();
  assert.equal(h.client.getStatus().connected, false);
});

test("invalidates locator on async spawn ENOENT error and synchronous spawn throw", async () => {
  let invalidations = 0;
  const locator = {
    resolve: () => "C:\\definitely\\missing\\codex-nope.exe",
    invalidate: () => { invalidations += 1; },
    getCachedPath: () => null,
  };

  // Async ENOENT error from real spawn
  const client1 = createAppServerClient({ locator, log: () => {} });
  await assert.rejects(() => client1.ensureConnected(), /spawn|ENOENT/i);
  assert.ok(invalidations >= 1);

  // Synchronous throw from spawnFn
  const beforeSync = invalidations;
  const client2 = createAppServerClient({
    locator,
    spawnFn: () => { throw new Error("EINVAL sync spawn fail"); },
    log: () => {},
  });
  await assert.rejects(() => client2.ensureConnected(), /EINVAL/);
  assert.equal(invalidations, beforeSync + 1);
  assert.equal(client2.getStatus().codexPath, null);
});

test("kills spawned child if initialize handshake fails or times out", async () => {
  let spawnedRef = null;
  let closed = false;
  const h = createMockHarness({
    rpcTimeoutMs: 80,
    spawnFn: () => {
      // Child that never replies to initialize
      spawnedRef = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      spawnedRef.once("close", () => { closed = true; });
      return spawnedRef;
    },
  });

  try {
    await assert.rejects(() => h.client.ensureConnected(), /timed out/i);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(closed, true, "hung child should be killed after handshake timeout");
  } finally {
    try { spawnedRef?.kill(); } catch {}
  }
});

test("ignores late close event from an already-replaced old child", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");

  let spawnIdx = 0;
  let oldChildRef = null;
  let newChildRef = null;
  const disconnects = [];
  const client = createAppServerClient({
    locator: { resolve: () => "C:\\mock\\codex.exe", invalidate: () => {}, getCachedPath: () => "C:\\mock\\codex.exe" },
    onDisconnect: (r) => disconnects.push(r),
    log: () => {},
    spawnFn: () => {
      spawnIdx += 1;
      if (spawnIdx === 1) {
        // Fake child #1 that ignores stdin.end() and emits 'close' late
        const c1 = new EventEmitter();
        c1.stdin = new PassThrough();
        c1.stdout = new PassThrough();
        c1.stderr = new PassThrough();
        c1.kill = () => {};
        c1.stdin.on("data", (d) => {
          const lines = d.toString("utf8").split("\n").filter(Boolean);
          for (const l of lines) {
            const m = JSON.parse(l);
            if (m.method === "initialize") {
              c1.stdout.write(JSON.stringify({ id: m.id, result: { userAgent: "old/1" } }) + "\n");
            }
          }
        });
        oldChildRef = c1;
        return c1;
      }
      // Child #2: real mock process
      newChildRef = spawn(process.execPath, ["-e", MOCK_SERVER_SCRIPT], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      return newChildRef;
    },
  });

  try {
    await client.ensureConnected();
    await client.close();

    // Start new connection (connectPromise != null) and fire late 'close' on old child mid-handshake!
    const newConnP = client.ensureConnected();
    oldChildRef.emit("close", 0, null);
    const info = await newConnP;
    assert.equal(info.userAgent, "mock-codex/1.0");
    assert.equal(client.getStatus().connected, true);
    assert.equal(disconnects.length, 0);
  } finally {
    await client.close();
    try { newChildRef?.kill(); } catch {}
  }
});
