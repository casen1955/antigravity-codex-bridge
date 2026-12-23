import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

const WORK_DIR = path.resolve(os.tmpdir(), "codex-bridge-demo");
const OTHER_DIR = path.resolve(os.tmpdir(), "codex-bridge-other");
const MISSING_DIR = path.resolve(os.tmpdir(), "codex-bridge-missing");
const SHOT_FILE = path.join(WORK_DIR, "shot.png");
const MOCK_HOME = path.resolve(os.tmpdir(), "mock-codex-home");
import { createSessionStore } from "../session-store.mjs";
import { createBridgeService, CONCISE_SUBAGENT_INSTRUCTIONS, BLIND_REVIEWER_INSTRUCTIONS, TOOLS } from "../bridge-service.mjs";

function makeFakeEnv(handlers = {}) {
  const store = createSessionStore();
  const calls = [];
  const serverResponses = [];
  const dirs = new Set([WORK_DIR, OTHER_DIR]);
  const files = new Set([SHOT_FILE]);

  const client = {
    async ensureConnected() {
      return { userAgent: "codex-mock/0.178", codexHome: MOCK_HOME };
    },
    async request(method, params) {
      calls.push({ method, params });
      if (handlers[method]) {
        return handlers[method](params, { store, calls });
      }
      throw new Error(`Unhandled mock RPC: ${method}`);
    },
    sendServerResponse(rpcId, result) {
      serverResponses.push({ rpcId, result });
    },
    getStatus() {
      return {
        connected: true,
        codexPath: "C:\\WindowsApps\\OpenAI.Codex\\codex.exe",
        serverInfo: { userAgent: "codex-mock/0.178" },
        stderrTail: [],
      };
    },
  };

  const locator = {
    resolve: () => "C:\\WindowsApps\\OpenAI.Codex\\codex.exe",
    getCachedPath: () => "C:\\WindowsApps\\OpenAI.Codex\\codex.exe",
    invalidate: () => {},
  };

  const bridge = createBridgeService({
    client,
    store,
    locator,
    existsSync: (p) => dirs.has(p) || files.has(p),
    statSync: (p) => ({ isDirectory: () => dirs.has(p), isFile: () => files.has(p) }),
  });

  return { bridge, store, calls, serverResponses };
}

function makeCtx(ac = new AbortController()) {
  return { signal: ac.signal, reportProgress: () => {}, requestId: 1 };
}

test("exposes all 10 expected MCP tool definitions with valid inputSchema", () => {
  const names = TOOLS.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "codex_compact",
    "codex_fork_thread",
    "codex_health",
    "codex_interrupt",
    "codex_list_threads",
    "codex_read_thread",
    "codex_respond_request",
    "codex_send",
    "codex_steer",
    "codex_wait",
  ]);
  for (const tool of TOOLS) {
    assert.equal(typeof tool.description, "string");
    assert.equal(tool.inputSchema.type, "object");
  }
});

test("codex_send (new thread) validates cwd, applies safety defaults, attaches localImage, clamps wait_seconds, and returns completed snapshot", async () => {
  const env = makeFakeEnv({
    "thread/start": (params) => ({
      thread: { id: "th-new-1" },
      cwd: params.cwd,
      model: params.model || "gpt-6.2-sol",
      sandbox: params.sandbox,
      approvalPolicy: params.approvalPolicy,
      approvalsReviewer: params.approvalsReviewer,
    }),
    "turn/start": (params, { store }) => {
      setTimeout(() => {
        store.handleNotification("turn/completed", {
          threadId: params.threadId,
          turn: { id: "turn-1", status: "completed", items: [{ type: "agentMessage", id: "m1", text: "Done!" }] },
        });
      }, 10);
      return { turn: { id: "turn-1", status: "inProgress" } };
    },
  });

  // Missing cwd must fail
  await assert.rejects(() => env.bridge.callTool("codex_send", { prompt: "hi" }, makeCtx()), /cwd/i);
  // Non-existent cwd must fail
  await assert.rejects(() => env.bridge.callTool("codex_send", { prompt: "hi", cwd: MISSING_DIR }, makeCtx()), /directory/i);

  const res = await env.bridge.callTool(
    "codex_send",
    {
      prompt: "Implement feature",
      cwd: WORK_DIR,
      images: [SHOT_FILE],
      reasoning_effort: "medium",
      wait_seconds: 999, // clamped to 45
    },
    makeCtx()
  );

  assert.equal(res.thread_id, "th-new-1");
  assert.equal(res.status, "completed");
  assert.equal(res.reply, "Done!");

  const startCall = env.calls.find((c) => c.method === "thread/start");
  assert.equal(startCall.params.sandbox, "workspace-write");
  assert.equal(startCall.params.approvalPolicy, "on-request");
  assert.equal(startCall.params.approvalsReviewer, "user");

  const turnCall = env.calls.find((c) => c.method === "turn/start");
  assert.deepEqual(turnCall.params.input, [
    { type: "text", text: "Implement feature" },
    { type: "localImage", path: SHOT_FILE },
  ]);
  assert.equal(turnCall.params.effort, "medium");
});

test("codex_send (loaded thread) rejects creation-only params, guards active turn, inherits policy, and maps explicit sandbox to sandboxPolicy", async () => {
  const env = makeFakeEnv({
    "turn/start": (params, { store }) => {
      setTimeout(() => {
        store.handleNotification("turn/completed", {
          threadId: params.threadId,
          turn: { id: "turn-2", status: "completed", items: [{ type: "agentMessage", id: "m2", text: "Follow-up ok" }] },
        });
      }, 10);
      return { turn: { id: "turn-2", status: "inProgress" } };
    },
  });

  env.store.markThreadLoaded("th-1", {
    cwd: WORK_DIR,
    model: "gpt-6.2-sol",
    sandbox: "read-only",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  });

  await assert.rejects(
    () => env.bridge.callTool("codex_send", { thread_id: "th-1", prompt: "x", developer_instructions: "no" }, makeCtx()),
    /developer_instructions/
  );
  await assert.rejects(
    () => env.bridge.callTool("codex_send", { thread_id: "th-1", prompt: "x", ephemeral: true }, makeCtx()),
    /ephemeral/
  );

  // Active running turn blocks new codex_send
  env.store.registerTurnStart("th-1", "turn-active");
  await assert.rejects(
    () => env.bridge.callTool("codex_send", { thread_id: "th-1", prompt: "x" }, makeCtx()),
    /codex_steer/
  );
  env.store.handleNotification("turn/completed", { threadId: "th-1", turn: { id: "turn-active", status: "completed", items: [] } });

  // Explicit sandbox override maps to TurnStartParams.sandboxPolicy union
  const res = await env.bridge.callTool(
    "codex_send",
    { thread_id: "th-1", prompt: "Now edit", sandbox: "workspace-write" },
    makeCtx()
  );
  assert.equal(res.status, "completed");
  const turnCall = env.calls.find((c) => c.method === "turn/start");
  assert.deepEqual(turnCall.params.sandboxPolicy, { type: "workspaceWrite" });
  assert.equal("approvalPolicy" in turnCall.params, false, "omitted approval_policy should inherit");
});

test("codex_send auto-resumes unloaded known bridge thread (keeping read-only) and external thread (no sandbox escalation + safe approval routing)", async () => {
  const env = makeFakeEnv({
    "thread/resume": (params) => ({
      thread: { id: params.threadId },
      cwd: params.cwd || WORK_DIR,
      model: "gpt-6.2-sol",
      sandbox: params.sandbox || "read-only",
      approvalPolicy: params.approvalPolicy,
      approvalsReviewer: params.approvalsReviewer,
    }),
    "turn/start": (params) => ({ turn: { id: "t-resumed", status: "inProgress" } }),
  });

  // Known bridge thread after disconnect
  env.store.markThreadLoaded("th-known", { cwd: WORK_DIR, sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user" });
  env.store.onAppServerDisconnected("restart");

  await env.bridge.callTool("codex_send", { thread_id: "th-known", prompt: "continue", wait_seconds: 0 }, makeCtx());
  const resumeKnown = env.calls.find((c) => c.method === "thread/resume" && c.params.threadId === "th-known");
  assert.equal(resumeKnown.params.sandbox, "read-only");
  assert.equal(resumeKnown.params.approvalPolicy, "on-request");
  assert.equal(resumeKnown.params.approvalsReviewer, "user");

  // Unknown external desktop thread
  await env.bridge.callTool("codex_send", { thread_id: "th-desktop", prompt: "continue", wait_seconds: 0 }, makeCtx());
  const resumeExt = env.calls.find((c) => c.method === "thread/resume" && c.params.threadId === "th-desktop");
  assert.equal("sandbox" in resumeExt.params, false);
  assert.equal(resumeExt.params.approvalPolicy, "on-request");
  assert.equal(resumeExt.params.approvalsReviewer, "user");
});

test("codex_wait, codex_steer, and codex_interrupt drive an active turn", async () => {
  const env = makeFakeEnv({
    "turn/steer": (params) => ({ turnId: params.expectedTurnId }),
    "turn/interrupt": (params, { store }) => {
      setTimeout(() => {
        store.handleNotification("turn/completed", {
          threadId: params.threadId,
          turn: { id: params.turnId, status: "interrupted", items: [] },
        });
      }, 10);
      return {};
    },
  });

  env.store.markThreadLoaded("th-run", { cwd: WORK_DIR });
  env.store.registerTurnStart("th-run", "turn-9");

  const peek = await env.bridge.callTool("codex_wait", { thread_id: "th-run", wait_seconds: 0 }, makeCtx());
  assert.equal(peek.status, "running");

  const steered = await env.bridge.callTool(
    "codex_steer",
    { thread_id: "th-run", prompt: "Focus only on src/foo.js", wait_seconds: 0 },
    makeCtx()
  );
  assert.equal(steered.status, "running");
  const steerCall = env.calls.find((c) => c.method === "turn/steer");
  assert.equal(steerCall.params.expectedTurnId, "turn-9");
  assert.deepEqual(steerCall.params.input, [{ type: "text", text: "Focus only on src/foo.js" }]);

  const stopped = await env.bridge.callTool("codex_interrupt", { thread_id: "th-run" }, makeCtx());
  assert.equal(stopped.status, "interrupted");
});

test("AbortSignal triggers turn/interrupt by default, and skips interrupt when keep_running_on_cancel is true", async () => {
  const env = makeFakeEnv({
    "turn/interrupt": () => ({}),
  });
  env.store.markThreadLoaded("th-c", { cwd: WORK_DIR });
  env.store.registerTurnStart("th-c", "turn-c1");

  // Default: abort triggers turn/interrupt
  const ac1 = new AbortController();
  const p1 = env.bridge.callTool("codex_wait", { thread_id: "th-c", wait_seconds: 5 }, makeCtx(ac1));
  setTimeout(() => ac1.abort(new Error("stop")), 20);
  await p1;
  assert.equal(env.calls.filter((c) => c.method === "turn/interrupt").length, 1);

  // keep_running_on_cancel: true skips turn/interrupt
  const ac2 = new AbortController();
  const p2 = env.bridge.callTool(
    "codex_wait",
    { thread_id: "th-c", wait_seconds: 5, keep_running_on_cancel: true },
    makeCtx(ac2)
  );
  setTimeout(() => ac2.abort(new Error("stop")), 20);
  await p2;
  assert.equal(env.calls.filter((c) => c.method === "turn/interrupt").length, 1);
});

test("codex_respond_request routes command approval, permissions approval, and user input answers", async () => {
  const env = makeFakeEnv();
  env.store.markThreadLoaded("th-r", { cwd: WORK_DIR });
  env.store.registerTurnStart("th-r", "turn-r1");

  const r1 = env.store.registerServerRequest("rpc-cmd", "item/commandExecution/requestApproval", {
    threadId: "th-r",
    turnId: "turn-r1",
    command: "git push",
  });
  await env.bridge.callTool("codex_respond_request", { request_id: r1.requestId, decision: "decline", wait_seconds: 0 }, makeCtx());
  assert.deepEqual(env.serverResponses[0], { rpcId: "rpc-cmd", result: { decision: "decline" } });

  const r2 = env.store.registerServerRequest("rpc-perm", "item/permissions/requestApproval", {
    threadId: "th-r",
    turnId: "turn-r1",
    permissions: { network: { enabled: true } },
  });
  await env.bridge.callTool("codex_respond_request", { request_id: r2.requestId, grant_permissions: true, scope: "session", wait_seconds: 0 }, makeCtx());
  assert.deepEqual(env.serverResponses[1], {
    rpcId: "rpc-perm",
    result: { permissions: { network: { enabled: true } }, scope: "session" },
  });

  const r3 = env.store.registerServerRequest("rpc-q", "item/tool/requestUserInput", {
    threadId: "th-r",
    turnId: "turn-r1",
    questions: [{ id: "q1", question: "Pick one" }],
  });
  await env.bridge.callTool(
    "codex_respond_request",
    { request_id: r3.requestId, answers: { q1: "Option A" }, wait_seconds: 0 },
    makeCtx()
  );
  assert.deepEqual(env.serverResponses[2], {
    rpcId: "rpc-q",
    result: { answers: { q1: { answers: ["Option A"] } } },
  });
});

test("codex_list_threads, codex_read_thread, codex_fork_thread, and codex_health format structured responses", async () => {
  const env = makeFakeEnv({
    "thread/list": () => ({
      data: [{ id: "th-1", name: "My thread", preview: "hello", cwd: WORK_DIR, updatedAt: 1700000000, source: "desktop" }],
      nextCursor: "cur-2",
    }),
    "thread/read": () => ({
      thread: {
        id: "th-1",
        name: "My thread",
        cwd: WORK_DIR,
        model: "gpt-6.2-sol",
        turns: [
          { id: "t1", status: "completed", items: [{ type: "userMessage", content: [{ type: "text", text: "q1" }] }, { type: "agentMessage", text: "a1" }] },
          { id: "t2", status: "completed", items: [{ type: "userMessage", content: [{ type: "text", text: "q2" }] }, { type: "agentMessage", text: "a2" }] },
          { id: "t3", status: "completed", items: [{ type: "userMessage", content: [{ type: "text", text: "q3" }] }, { type: "agentMessage", text: "a3" }] },
        ],
      },
    }),
    "thread/fork": (params) => ({
      thread: { id: "th-forked" },
      cwd: params.cwd || WORK_DIR,
      model: "gpt-6.2-sol",
      sandbox: params.sandbox || "workspace-write",
      approvalPolicy: params.approvalPolicy,
      approvalsReviewer: params.approvalsReviewer,
    }),
    "account/read": () => ({ account: { type: "chatgpt", planType: "free" }, requiresOpenaiAuth: true }),
    "model/list": () => ({ data: [{ id: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", isDefault: true }] }),
  });

  const listed = await env.bridge.callTool("codex_list_threads", { limit: 10 }, makeCtx());
  assert.equal(listed.threads.length, 1);
  assert.equal(listed.next_cursor, "cur-2");
  assert.equal("live_status" in listed.threads[0], false, "idle live_status should be omitted for compactness");

  const readRes = await env.bridge.callTool("codex_read_thread", { thread_id: "th-1", max_turns: 2 }, makeCtx());
  assert.equal(readRes.turns.length, 2);
  assert.equal(readRes.turns[0].turn_id, "t2");
  assert.equal(readRes.turns[1].assistant_reply, "a3");

  const healthBeforeFork = await env.bridge.callTool("codex_health", {}, makeCtx());
  assert.equal(healthBeforeFork.connected, true);
  assert.equal(healthBeforeFork.account.auth_mode, "chatgpt");
  assert.equal(healthBeforeFork.models[0].id, "gpt-6.2-sol");
  assert.equal("stderr_tail" in healthBeforeFork, false, "empty stderr_tail should be omitted");
  assert.equal("active_threads" in healthBeforeFork, false, "empty active_threads should be omitted");

  const forkRes = await env.bridge.callTool("codex_fork_thread", { thread_id: "th-1" }, makeCtx());
  assert.equal(forkRes.thread_id, "th-forked");
  assert.equal(env.store.isThreadLoaded("th-forked"), true);

  const healthAfterFork = await env.bridge.callTool("codex_health", {}, makeCtx());
  assert.equal(healthAfterFork.active_threads.length, 1);
});

test("preserves completed status when turn/completed arrives synchronously before turn/start resolves", async () => {
  const env = makeFakeEnv({
    "thread/start": (params) => ({
      thread: { id: "th-fast-race" },
      cwd: params.cwd,
      model: "gpt-6-luna",
      sandbox: params.sandbox,
      approvalPolicy: params.approvalPolicy,
      approvalsReviewer: params.approvalsReviewer,
    }),
    "turn/start": (params, { store }) => {
      // Simulate notification arriving before turn/start promise resolves to handleSend
      store.handleNotification("turn/completed", {
        threadId: params.threadId,
        turn: { id: "t-fast", status: "completed", items: [{ type: "agentMessage", id: "m1", text: "instant" }] },
      });
      return { turn: { id: "t-fast", status: "inProgress" } };
    },
  });

  const res = await env.bridge.callTool(
    "codex_send",
    { prompt: "fast", cwd: WORK_DIR, wait_seconds: 5 },
    makeCtx()
  );
  assert.equal(res.status, "completed");
  assert.equal(res.reply, "instant");
  assert.equal(env.store.getActiveTurn("th-fast-race"), null);
});

test("translates v2 decision names to v1 ReviewDecision for legacy execCommandApproval and applyPatchApproval", async () => {
  const env = makeFakeEnv();
  env.store.markThreadLoaded("th-v1", { cwd: WORK_DIR });
  env.store.registerTurnStart("th-v1", "t-v1");

  const rExec = env.store.registerServerRequest("rpc-v1-a", "execCommandApproval", {
    conversationId: "th-v1",
    command: ["ls"],
  });
  await env.bridge.callTool("codex_respond_request", { request_id: rExec.requestId, decision: "accept", wait_seconds: 0 }, makeCtx());
  assert.deepEqual(env.serverResponses[0], { rpcId: "rpc-v1-a", result: { decision: "approved" } });

  const rPatch = env.store.registerServerRequest("rpc-v1-b", "applyPatchApproval", {
    conversationId: "th-v1",
    fileChanges: {},
  });
  await env.bridge.callTool("codex_respond_request", { request_id: rPatch.requestId, decision: "decline", wait_seconds: 0 }, makeCtx());
  assert.equal(env.serverResponses[1].rpcId, "rpc-v1-b");
  assert.equal(typeof env.serverResponses[1].result.decision.denied.rejection, "string");

  const rAbort = env.store.registerServerRequest("rpc-v1-c", "execCommandApproval", {
    conversationId: "th-v1",
    command: ["rm"],
  });
  await env.bridge.callTool("codex_respond_request", { request_id: rAbort.requestId, decision: "cancel", wait_seconds: 0 }, makeCtx());
  assert.deepEqual(env.serverResponses[2], { rpcId: "rpc-v1-c", result: { decision: "abort" } });
});

test("rejects relative cwd and relative or directory image paths", async () => {
  const env = makeFakeEnv({
    "thread/start": () => ({ thread: { id: "th-x" }, cwd: WORK_DIR, model: "m", sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user" }),
  });

  await assert.rejects(
    () => env.bridge.callTool("codex_send", { prompt: "hi", cwd: "." }, makeCtx()),
    /absolute/i
  );
  await assert.rejects(
    () => env.bridge.callTool("codex_send", { prompt: "hi", cwd: WORK_DIR, images: ["shot.png"] }, makeCtx()),
    /absolute/i
  );
  await assert.rejects(
    () => env.bridge.callTool("codex_send", { prompt: "hi", cwd: WORK_DIR, images: [WORK_DIR] }, makeCtx()),
    /file/i
  );
});

test("aborts before turn/start if cancelled during thread/start, and sends turn/interrupt if cancelled during turn/start", async () => {
  const ac1 = new AbortController();
  const env1 = makeFakeEnv({
    "thread/start": async (params) => {
      ac1.abort(new Error("user stopped early"));
      return { thread: { id: "th-ab1" }, cwd: params.cwd, model: "m", sandbox: params.sandbox, approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer };
    },
    "turn/start": () => {
      throw new Error("turn/start should NOT be called after abort during thread/start");
    },
  });

  await assert.rejects(
    () => env1.bridge.callTool("codex_send", { prompt: "hi", cwd: WORK_DIR }, makeCtx(ac1)),
    /cancel/i
  );

  const ac2 = new AbortController();
  const env2 = makeFakeEnv({
    "thread/start": (params) => ({ thread: { id: "th-ab2" }, cwd: params.cwd, model: "m", sandbox: params.sandbox, approvalPolicy: params.approvalPolicy, approvalsReviewer: params.approvalsReviewer }),
    "turn/start": async () => {
      ac2.abort(new Error("user stopped mid turn/start"));
      return { turn: { id: "t-ab2", status: "inProgress" } };
    },
    "turn/interrupt": () => ({}),
  });

  await env2.bridge.callTool("codex_send", { prompt: "hi", cwd: WORK_DIR, wait_seconds: 5 }, makeCtx(ac2));
  assert.equal(env2.calls.filter((c) => c.method === "turn/interrupt").length, 1);
});

test("truncates oversized turn replies in codex_read_thread to prevent context flooding", async () => {
  const huge = "x".repeat(70000);
  const env = makeFakeEnv({
    "thread/read": () => ({
      thread: {
        id: "th-big",
        turns: [{ id: "t1", status: "completed", items: [{ type: "userMessage", content: [{ type: "text", text: huge }] }, { type: "agentMessage", text: huge }] }],
      },
    }),
  });

  const res = await env.bridge.callTool("codex_read_thread", { thread_id: "th-big" }, makeCtx());
  assert.ok(res.turns[0].assistant_reply.length <= 1600, "compact read should cap around 1500 chars");
  assert.match(res.turns[0].assistant_reply, /truncated/i);
  assert.ok(res.turns[0].user_prompt.length <= 1600);

  const fullRes = await env.bridge.callTool("codex_read_thread", { thread_id: "th-big", detail: "full" }, makeCtx());
  assert.ok(fullRes.turns[0].assistant_reply.length > 7500 && fullRes.turns[0].assistant_reply.length < 8100);
});

test("codex_send injects CONCISE_SUBAGENT_INSTRUCTIONS by default, merges custom instructions, supports concise_mode: false, rejects concise_mode on existing thread, and forwards reasoning_summary", async () => {
  const env = makeFakeEnv({
    "thread/start": (params) => ({
      thread: { id: `th-${env.calls.length}` },
      cwd: params.cwd,
      model: "gpt-6-luna",
      sandbox: params.sandbox,
      approvalPolicy: params.approvalPolicy,
      approvalsReviewer: params.approvalsReviewer,
    }),
    "turn/start": () => ({ turn: { id: `t-${env.calls.length}`, status: "inProgress" } }),
  });

  // 1. Default new thread injects CONCISE_SUBAGENT_INSTRUCTIONS & summary: "none"
  const r1 = await env.bridge.callTool("codex_send", { prompt: "do x", cwd: WORK_DIR, wait_seconds: 0 }, makeCtx());
  const starts = () => env.calls.filter((c) => c.method === "thread/start");
  const turns = () => env.calls.filter((c) => c.method === "turn/start");
  assert.equal(starts()[0].params.developerInstructions, CONCISE_SUBAGENT_INSTRUCTIONS);
  assert.equal(turns()[0].params.summary, "none");

  // 2. Merges custom developer_instructions after concise prefix
  await env.bridge.callTool(
    "codex_send",
    { prompt: "do y", cwd: WORK_DIR, developer_instructions: "Use TypeScript.", reasoning_summary: "concise", wait_seconds: 0 },
    makeCtx()
  );
  assert.ok(starts()[1].params.developerInstructions.startsWith(CONCISE_SUBAGENT_INSTRUCTIONS));
  assert.ok(starts()[1].params.developerInstructions.includes("Use TypeScript."));
  assert.equal(turns()[1].params.summary, "concise");

  // 3. concise_mode: false omits default concise prefix
  await env.bridge.callTool(
    "codex_send",
    { prompt: "do z", cwd: WORK_DIR, concise_mode: false, wait_seconds: 0 },
    makeCtx()
  );
  assert.equal("developerInstructions" in starts()[2].params, false);

  // 4. concise_mode on existing thread fails fast
  env.store.handleNotification("turn/completed", { threadId: r1.thread_id, turn: { id: r1.turn_id, status: "completed", items: [] } });
  await assert.rejects(
    () => env.bridge.callTool("codex_send", { thread_id: r1.thread_id, prompt: "more", concise_mode: false }, makeCtx()),
    /concise_mode/
  );
});

test("codex_wait defaults to compact + incremental delta across repeated polls and supports detail: full", async () => {
  const env = makeFakeEnv();
  env.store.markThreadLoaded("th-poll", { cwd: WORK_DIR });
  env.store.registerTurnStart("th-poll", "t-p1");
  env.store.handleNotification("item/agentMessage/delta", { threadId: "th-poll", turnId: "t-p1", itemId: "m1", delta: "Working..." });
  env.store.handleNotification("item/completed", {
    threadId: "th-poll",
    turnId: "t-p1",
    item: { type: "commandExecution", id: "c1", command: "npm test", status: "completed", exitCode: 0, aggregatedOutput: "PASS" },
  });

  const p1 = await env.bridge.callTool("codex_wait", { thread_id: "th-poll", wait_seconds: 0 }, makeCtx());
  assert.equal(p1.reply_delta, "Working...");
  assert.equal(p1.new_activity.length, 1);

  const p2 = await env.bridge.callTool("codex_wait", { thread_id: "th-poll", wait_seconds: 0 }, makeCtx());
  assert.equal("reply_delta" in p2, false);
  assert.equal("new_activity" in p2, false);

  const full = await env.bridge.callTool("codex_wait", { thread_id: "th-poll", wait_seconds: 0, detail: "full" }, makeCtx());
  assert.equal(full.reply, "Working...");
  assert.equal(full.activity.length, 1);
});

test("codex_compact rejects active turn, auto-resumes unloaded thread safely, and waits for compaction", async () => {
  const env = makeFakeEnv({
    "thread/resume": (params) => ({
      thread: { id: params.threadId },
      cwd: WORK_DIR,
      model: "gpt-6-luna",
      sandbox: "read-only",
      approvalPolicy: params.approvalPolicy,
      approvalsReviewer: params.approvalsReviewer,
    }),
    "thread/compact/start": (params, { store }) => {
      setTimeout(() => {
        store.handleNotification("thread/compacted", { threadId: params.threadId, turnId: "tc-1" });
      }, 10);
      return {};
    },
  });

  // Active turn must be rejected
  env.store.markThreadLoaded("th-busy", { cwd: WORK_DIR });
  env.store.registerTurnStart("th-busy", "t-active");
  await assert.rejects(() => env.bridge.callTool("codex_compact", { thread_id: "th-busy" }, makeCtx()), /active turn/i);

  // Unloaded external thread auto-resumes safely then compacts
  const res = await env.bridge.callTool("codex_compact", { thread_id: "th-ext-old", wait_seconds: 5 }, makeCtx());
  assert.equal(res.status, "compacted");
  const resumeCall = env.calls.find((c) => c.method === "thread/resume" && c.params.threadId === "th-ext-old");
  assert.ok(resumeCall);
  assert.equal("sandbox" in resumeCall.params, false);
  assert.equal(resumeCall.params.approvalPolicy, "on-request");
  assert.equal(resumeCall.params.approvalsReviewer, "user");
});

test("codex_list_threads defaults limit to 10 and truncates long preview to 160 chars", async () => {
  const longPreview = "p".repeat(300);
  const env = makeFakeEnv({
    "thread/list": (params) => ({
      data: [{ id: "th-long", name: null, preview: longPreview, cwd: WORK_DIR, updatedAt: 1700000000 }],
      nextCursor: null,
    }),
  });

  const res = await env.bridge.callTool("codex_list_threads", {}, makeCtx());
  assert.equal(env.calls[0].params.limit, 10);
  assert.ok(res.threads[0].preview.length <= 185);
  assert.match(res.threads[0].preview, /truncated|\.\.\./i);
  assert.equal("name" in res.threads[0], false);
  assert.equal("next_cursor" in res, false);
});

test("codex_compact marks compaction failed cleanly if thread/compact/start RPC throws", async () => {
  const env = makeFakeEnv({
    "thread/compact/start": () => {
      throw new Error("server busy");
    },
  });
  env.store.markThreadLoaded("th-cmp-err", { cwd: WORK_DIR });

  await assert.rejects(() => env.bridge.callTool("codex_compact", { thread_id: "th-cmp-err" }, makeCtx()), /server busy/);
  const snap = env.store.getCompactionSnapshot("th-cmp-err");
  assert.equal(snap.status, "failed");
  assert.match(snap.error, /server busy/);
});

test("CONCISE_SUBAGENT_INSTRUCTIONS tells Codex not to waste retries hunting missing sandbox runtimes", () => {
  assert.match(CONCISE_SUBAGENT_INSTRUCTIONS, /missing|unavailable/i);
  assert.match(CONCISE_SUBAGENT_INSTRUCTIONS, /sandbox|retry|retries/i);
});

test("codex_send auto-falls back to account default model when thread/start picks a stale config.toml model absent from cached model/list", async () => {
  let modelListCalls = 0;
  const env = makeFakeEnv({
    "model/list": () => {
      modelListCalls += 1;
      return {
        data: [
          { id: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", isDefault: true },
          { id: "gpt-6-luna", displayName: "GPT-6 Luna", isDefault: false },
        ],
      };
    },
    "thread/start": (params) => ({
      thread: { id: `th-${env.calls.length}` },
      cwd: params.cwd,
      model: params.model || "gpt-6.2-sol", // stale unsupported model from config.toml
      sandbox: params.sandbox,
      approvalPolicy: params.approvalPolicy,
      approvalsReviewer: params.approvalsReviewer,
    }),
    "turn/start": (params, { store }) => {
      store.handleNotification("turn/completed", {
        threadId: params.threadId,
        turn: { id: "t-fb", status: "completed", items: [{ type: "agentMessage", id: "m1", text: "ok" }] },
      });
      return { turn: { id: "t-fb", status: "inProgress" } };
    },
  });

  // First new thread without explicit model: detects gpt-6.2-sol not in model/list -> passes gpt-6.3-astra on turn/start
  const res1 = await env.bridge.callTool("codex_send", { prompt: "hi", cwd: WORK_DIR, wait_seconds: 5 }, makeCtx());
  assert.equal(res1.status, "completed");
  const turn1 = env.calls.find((c) => c.method === "turn/start");
  assert.equal(turn1.params.model, "gpt-6.3-astra");
  assert.equal(modelListCalls, 1);

  // Second new thread reuses cached model/list (still only 1 RPC call!)
  await env.bridge.callTool("codex_send", { prompt: "hi2", cwd: WORK_DIR, wait_seconds: 5 }, makeCtx());
  assert.equal(modelListCalls, 1, "model/list should be cached across calls on same connection");
});

test("does not pollute remembered thread policy if turn/start rejects", async () => {
  const env = makeFakeEnv({
    "turn/start": () => {
      throw new Error("model rejected");
    },
  });
  env.store.markThreadLoaded("th-safe", {
    cwd: WORK_DIR,
    sandbox: "read-only",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  });

  await assert.rejects(
    () => env.bridge.callTool("codex_send", { thread_id: "th-safe", prompt: "escalate", sandbox: "danger-full-access" }, makeCtx()),
    /model rejected/
  );
  assert.equal(env.store.getRememberedPolicy("th-safe").sandbox, "read-only");
});

test("serializes concurrent codex_send and codex_compact calls on the same thread_id", async () => {
  let resumeStarts = 0;
  const env = makeFakeEnv({
    "thread/resume": async (params) => {
      resumeStarts += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { thread: { id: params.threadId }, cwd: WORK_DIR, model: "gpt-6-luna", sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user" };
    },
    "turn/start": () => ({ turn: { id: "t-lock-1", status: "inProgress" } }),
  });

  const p1 = env.bridge.callTool("codex_send", { thread_id: "th-race-lock", prompt: "first", wait_seconds: 0 }, makeCtx());
  const p2 = env.bridge.callTool("codex_send", { thread_id: "th-race-lock", prompt: "second", wait_seconds: 0 }, makeCtx());

  const [r1, r2] = await Promise.allSettled([p1, p2]);
  assert.equal(r1.status, "fulfilled");
  assert.equal(r2.status, "rejected");
  assert.match(r2.reason.message, /busy|in progress|active turn/i);
  assert.equal(resumeStarts, 1);
});

test("paginates model/list across cursors so models on page 2 are recognized as supported without false fallback", async () => {
  const env = makeFakeEnv({
    "model/list": (params) => {
      if (!params.cursor) {
        return { data: [{ id: "gpt-default", isDefault: true }], nextCursor: "p2" };
      }
      return { data: [{ id: "gpt-page-2", isDefault: false }], nextCursor: null };
    },
    "thread/start": (params) => ({
      thread: { id: "th-p2" },
      cwd: params.cwd,
      model: "gpt-page-2",
      sandbox: params.sandbox,
      approvalPolicy: params.approvalPolicy,
      approvalsReviewer: params.approvalsReviewer,
    }),
    "turn/start": (params, { store }) => {
      store.handleNotification("turn/completed", {
        threadId: params.threadId,
        turn: { id: "t-p2", status: "completed", items: [{ type: "agentMessage", id: "m1", text: "ok" }] },
      });
      return { turn: { id: "t-p2", status: "inProgress" } };
    },
  });

  await env.bridge.callTool("codex_send", { prompt: "hi", cwd: WORK_DIR, wait_seconds: 5 }, makeCtx());
  const turnCall = env.calls.find((c) => c.method === "turn/start");
  assert.equal("model" in turnCall.params, false, "page-2 model is supported and must not trigger fallback");
});

test("codex_send role='reviewer' enforces fresh read-only ephemeral thread with blind-reviewer instructions", async () => {
  let startCount = 0;
  const env = makeFakeEnv({
    "model/list": () => ({ data: [{ id: "gpt-default", isDefault: true }], nextCursor: null }),
    "thread/start": (params) => {
      startCount += 1;
      return {
        thread: { id: `th-rev-${startCount}` },
        cwd: params.cwd,
        model: "gpt-default",
        sandbox: params.sandbox,
        approvalPolicy: params.approvalPolicy,
        approvalsReviewer: params.approvalsReviewer,
      };
    },
    "turn/start": (params, { store }) => {
      store.handleNotification("turn/completed", {
        threadId: params.threadId,
        turn: { id: `t-rev-${startCount}`, status: "completed", items: [{ type: "agentMessage", id: "m1", text: "Verdict: PASS" }] },
      });
      return { turn: { id: `t-rev-${startCount}`, status: "inProgress" } };
    },
  });

  // Default reviewer settings: read-only + ephemeral=true + BLIND_REVIEWER_INSTRUCTIONS
  await env.bridge.callTool("codex_send", { prompt: "Review auth.mjs", cwd: WORK_DIR, role: "reviewer", wait_seconds: 5 }, makeCtx());
  const firstStart = env.calls.filter((c) => c.method === "thread/start")[0];
  assert.equal(firstStart.params.sandbox, "read-only");
  assert.equal(firstStart.params.ephemeral, true);
  assert.equal(firstStart.params.developerInstructions, BLIND_REVIEWER_INSTRUCTIONS);
  assert.match(BLIND_REVIEWER_INSTRUCTIONS, /Defects/i);
  assert.match(BLIND_REVIEWER_INSTRUCTIONS, /Verdict/i);
  assert.match(BLIND_REVIEWER_INSTRUCTIONS, /REJECT.*FIX.*PASS/);
  assert.match(BLIND_REVIEWER_INSTRUCTIONS, /praise/i);

  // Explicit ephemeral: false and custom developer_instructions merge cleanly
  await env.bridge.callTool(
    "codex_send",
    {
      prompt: "Review sql.mjs",
      cwd: WORK_DIR,
      role: "reviewer",
      ephemeral: false,
      developer_instructions: "Focus on injection paths.",
      wait_seconds: 5,
    },
    makeCtx()
  );
  const secondStart = env.calls.filter((c) => c.method === "thread/start")[1];
  assert.equal(secondStart.params.sandbox, "read-only");
  assert.equal(secondStart.params.ephemeral, false);
  assert.equal(secondStart.params.developerInstructions, `${BLIND_REVIEWER_INSTRUCTIONS}\n\nFocus on injection paths.`);
});

test("codex_send rejects role with existing thread_id, writable sandbox on reviewer, and invalid role", async () => {
  const env = makeFakeEnv({});
  env.store.markThreadLoaded("th-existing", { cwd: WORK_DIR, sandbox: "workspace-write" });

  await assert.rejects(
    () => env.bridge.callTool("codex_send", { thread_id: "th-existing", prompt: "review yourself", role: "reviewer" }, makeCtx()),
    /fresh isolated thread/i
  );
  await assert.rejects(
    () => env.bridge.callTool("codex_send", { thread_id: "th-existing", prompt: "continue", role: "executor" }, makeCtx()),
    /cannot be set when continuing/i
  );
  await assert.rejects(
    () => env.bridge.callTool("codex_send", { cwd: WORK_DIR, prompt: "review", role: "reviewer", sandbox: "workspace-write" }, makeCtx()),
    /read-only/i
  );
  await assert.rejects(
    () => env.bridge.callTool("codex_send", { cwd: WORK_DIR, prompt: "review", role: "reviewer", sandbox: "danger-full-access" }, makeCtx()),
    /read-only/i
  );
  await assert.rejects(
    () => env.bridge.callTool("codex_send", { cwd: WORK_DIR, prompt: "hi", role: "boss" }, makeCtx()),
    /Invalid role/i
  );
});

test("CONCISE_SUBAGENT_INSTRUCTIONS forbids praise filler and requires challenging flawed premises", () => {
  assert.match(CONCISE_SUBAGENT_INSTRUCTIONS, /praise/i);
  assert.match(CONCISE_SUBAGENT_INSTRUCTIONS, /flawed/i);
  assert.match(CONCISE_SUBAGENT_INSTRUCTIONS, /file:line/i);
});
