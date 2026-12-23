import test from "node:test";
import assert from "node:assert/strict";
import { createSessionStore, formatDiffStat, LIMITS } from "../session-store.mjs";

test("accumulates item/agentMessage/delta and reconciles authoritatively on item/completed without duplicating text", () => {
  const store = createSessionStore();
  store.markThreadLoaded("th-1", { cwd: "/workspace/demo", model: "gpt-6.2-sol", sandbox: "workspace-write" });
  store.registerTurnStart("th-1", "turn-1");

  store.handleNotification("turn/started", { threadId: "th-1", turn: { id: "turn-1", status: "inProgress" } });
  store.handleNotification("item/agentMessage/delta", { threadId: "th-1", turnId: "turn-1", itemId: "msg-1", delta: "你好，" });
  store.handleNotification("item/agentMessage/delta", { threadId: "th-1", turnId: "turn-1", itemId: "msg-1", delta: "世界！" });

  let snap = store.getTurnSnapshot("th-1");
  assert.equal(snap.status, "running");
  assert.equal(snap.reply, "你好，世界！");

  store.handleNotification("item/completed", {
    threadId: "th-1",
    turnId: "turn-1",
    item: { type: "agentMessage", id: "msg-1", text: "你好，世界！" },
  });
  store.handleNotification("turn/completed", {
    threadId: "th-1",
    turn: {
      id: "turn-1",
      status: "completed",
      durationMs: 1234,
      items: [{ type: "agentMessage", id: "msg-1", text: "你好，世界！" }],
    },
  });

  snap = store.getTurnSnapshot("th-1", { detail: "full" });
  assert.equal(snap.status, "completed");
  assert.equal(snap.reply, "你好，世界！");
  assert.equal(snap.duration_ms, 1234);
});

test("records commandExecution, fileChange, mcpToolCall, webSearch, plan activity and enforces caps", () => {
  const store = createSessionStore();
  store.registerTurnStart("th-2", "turn-1");

  const hugeOut = "A".repeat(LIMITS.MAX_CMD_OUTPUT + 500);
  store.handleNotification("item/completed", {
    threadId: "th-2",
    turnId: "turn-1",
    item: {
      type: "commandExecution",
      id: "cmd-0",
      command: "npm test",
      cwd: "/workspace/demo",
      status: "completed",
      exitCode: 0,
      aggregatedOutput: hugeOut,
    },
  });
  store.handleNotification("item/completed", {
    threadId: "th-2",
    turnId: "turn-1",
    item: {
      type: "fileChange",
      id: "fc-1",
      status: "completed",
      changes: [{ path: "src/app.js", kind: "update", diff: "+ok" }],
    },
  });
  store.handleNotification("item/completed", {
    threadId: "th-2",
    turnId: "turn-1",
    item: { type: "mcpToolCall", id: "mcp-1", server: "docs", tool: "search", status: "completed" },
  });
  store.handleNotification("item/completed", {
    threadId: "th-2",
    turnId: "turn-1",
    item: { type: "webSearch", id: "ws-1", query: "node test runner" },
  });
  store.handleNotification("turn/plan/updated", {
    threadId: "th-2",
    turnId: "turn-1",
    explanation: "Two steps",
    plan: [{ step: "Edit file", status: "completed" }],
  });

  // Push 55 more items to exercise the 50-item ring buffer cap
  for (let i = 1; i <= 55; i += 1) {
    store.handleNotification("item/completed", {
      threadId: "th-2",
      turnId: "turn-1",
      item: { type: "commandExecution", id: `cmd-${i}`, command: `echo ${i}`, status: "completed", exitCode: 0, aggregatedOutput: `out-${i}` },
    });
  }

  const snapDefault = store.getTurnSnapshot("th-2", { detail: "full" });
  assert.equal(snapDefault.activity.length, LIMITS.DEFAULT_ACTIVITY);
  assert.equal(snapDefault.activity[snapDefault.activity.length - 1].command, "echo 55");
  assert.deepEqual(snapDefault.plan, { explanation: "Two steps", steps: [{ step: "Edit file", status: "completed" }] });

  const snapMax = store.getTurnSnapshot("th-2", { detail: "full", activityLimit: 100 });
  assert.equal(snapMax.activity.length, LIMITS.MAX_ACTIVITY);

  // Verify command output truncation on a fresh turn
  store.registerTurnStart("th-2", "turn-2");
  store.handleNotification("item/completed", {
    threadId: "th-2",
    turnId: "turn-2",
    item: { type: "commandExecution", id: "cmd-big", command: "cat big", status: "completed", exitCode: 0, aggregatedOutput: hugeOut },
  });
  const snap2 = store.getTurnSnapshot("th-2", { turnId: "turn-2", detail: "full" });
  assert.ok(snap2.activity[0].output.length <= LIMITS.MAX_CMD_OUTPUT + 40);
  assert.match(snap2.activity[0].output, /truncated/i);
});

test("caps unified diff at 12000 chars and reply at 64000 chars with truncation flags", () => {
  const store = createSessionStore();
  store.registerTurnStart("th-3", "turn-1");

  const bigDiff = "d".repeat(LIMITS.MAX_DIFF + 300);
  const bigReply = "r".repeat(LIMITS.MAX_REPLY + 200);
  store.handleNotification("turn/diff/updated", { threadId: "th-3", turnId: "turn-1", diff: bigDiff });
  store.handleNotification("item/completed", {
    threadId: "th-3",
    turnId: "turn-1",
    item: { type: "agentMessage", id: "m-1", text: bigReply },
  });

  const snap = store.getTurnSnapshot("th-3", { detail: "full" });
  assert.equal(snap.diff_truncated, true);
  assert.equal(snap.diff_total_chars, bigDiff.length);
  assert.ok(snap.diff_summary.length <= LIMITS.MAX_DIFF + 40);
  assert.equal(snap.reply_truncated, true);
  assert.ok(snap.reply.length <= LIMITS.MAX_REPLY + 40);

  const snapNoDiff = store.getTurnSnapshot("th-3", { detail: "full", includeDiff: false });
  assert.equal(snapNoDiff.diff_summary, null);
});

test("waitForTurn resolves immediately if turn/completed or ServerRequest arrived before waitForTurn was called", async () => {
  const store = createSessionStore();
  store.registerTurnStart("th-fast", "turn-1");
  store.handleNotification("turn/completed", {
    threadId: "th-fast",
    turn: { id: "turn-1", status: "completed", items: [{ type: "agentMessage", id: "a1", text: "fast done" }] },
  });

  const t0 = Date.now();
  const snap = await store.waitForTurn("th-fast", "turn-1", 10);
  assert.ok(Date.now() - t0 < 200);
  assert.equal(snap.status, "completed");
  assert.equal(snap.reply, "fast done");

  // Also check ServerRequest arriving before waitForTurn
  store.registerTurnStart("th-req", "turn-1");
  store.registerServerRequest(99, "item/commandExecution/requestApproval", {
    threadId: "th-req",
    turnId: "turn-1",
    itemId: "item-1",
    command: "rm -rf /tmp/foo",
    reason: "needs escalation",
  });
  const t1 = Date.now();
  const snapReq = await store.waitForTurn("th-req", "turn-1", 10);
  assert.ok(Date.now() - t1 < 200);
  assert.equal(snapReq.status, "waiting_approval");
  assert.equal(snapReq.pending_requests.length, 1);
  assert.equal(snapReq.pending_requests[0].method, "item/commandExecution/requestApproval");
});

test("waitForTurn wakes on completion, ServerRequest, AbortSignal, disconnect, and timeout cleanly", async () => {
  const store = createSessionStore();

  // 1. Wakes on user input request
  store.registerTurnStart("th-w", "t-1");
  const p1 = store.waitForTurn("th-w", "t-1", 5);
  setTimeout(() => {
    store.registerServerRequest(10, "item/tool/requestUserInput", {
      threadId: "th-w",
      turnId: "t-1",
      itemId: "q-1",
      isBlocking: true,
      questions: [{ id: "q1", question: "Continue?" }],
    });
  }, 20);
  const s1 = await p1;
  assert.equal(s1.status, "waiting_input");
  assert.equal(s1.pending_requests[0].kind, "user_input");

  // Resolve via serverRequest/resolved notification
  store.handleNotification("serverRequest/resolved", { threadId: "th-w", requestId: 10 });
  assert.equal(store.getTurnSnapshot("th-w", { turnId: "t-1" }).status, "running");

  // 2. Timeout returns running cleanly
  const sTimeout = await store.waitForTurn("th-w", "t-1", 0.05);
  assert.equal(sTimeout.status, "running");

  // 3. AbortSignal wakes immediately
  const ac = new AbortController();
  const pAbort = store.waitForTurn("th-w", "t-1", 5, { signal: ac.signal });
  setTimeout(() => ac.abort(new Error("stop")), 20);
  const sAbort = await pAbort;
  assert.equal(sAbort.status, "running");

  // 4. App-server disconnect transitions running turns to failed and wakes waiter
  const pDisc = store.waitForTurn("th-w", "t-1", 5);
  setTimeout(() => store.onAppServerDisconnected("codex exited with code 1"), 20);
  const sDisc = await pDisc;
  assert.equal(sDisc.status, "failed");
  assert.match(sDisc.error, /codex exited with code 1/);
});

test("emits progress heartbeats while waiting and stops after wake", async () => {
  const store = createSessionStore();
  store.registerTurnStart("th-hb", "t-1");
  const beats = [];
  const waitP = store.waitForTurn("th-hb", "t-1", 2, {
    heartbeatMs: 25,
    reportProgress: (p, _t, msg) => beats.push({ p, msg }),
  });

  setTimeout(() => {
    store.handleNotification("turn/completed", {
      threadId: "th-hb",
      turn: { id: "t-1", status: "completed", items: [] },
    });
  }, 90);

  await waitP;
  const countAtWake = beats.length;
  assert.ok(countAtWake >= 1, "expected at least one heartbeat before wake");
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(beats.length, countAtWake, "heartbeat timer must stop after wake");
});

test("remembers bridge thread policy across disconnect while enforcing safe routing on unknown external threads", () => {
  const store = createSessionStore();
  store.markThreadLoaded("bridge-ro", {
    cwd: "/workspace/demo",
    model: "gpt-6.2-sol",
    sandbox: "read-only",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  });
  assert.equal(store.isThreadLoaded("bridge-ro"), true);

  store.onAppServerDisconnected("crash");
  assert.equal(store.isThreadLoaded("bridge-ro"), false);

  // Known bridge thread keeps its remembered read-only sandbox on auto-resume
  const knownResume = store.resolveResumePolicy("bridge-ro", {});
  assert.equal(knownResume.isKnownBridgeThread, true);
  assert.equal(knownResume.params.sandbox, "read-only");
  assert.equal(knownResume.params.approvalPolicy, "on-request");
  assert.equal(knownResume.params.approvalsReviewer, "user");

  // Unknown external thread omits sandbox (no silent escalation) and enforces safe approval routing
  const extResume = store.resolveResumePolicy("desktop-thread-99", {});
  assert.equal(extResume.isKnownBridgeThread, false);
  assert.equal("sandbox" in extResume.params, false);
  assert.equal(extResume.params.approvalPolicy, "on-request");
  assert.equal(extResume.params.approvalsReviewer, "user");

  // Caller override on external thread is respected
  const extOverride = store.resolveResumePolicy("desktop-thread-99", {
    sandbox: "workspace-write",
    approvalsReviewer: "auto_review",
  });
  assert.equal(extOverride.params.sandbox, "workspace-write");
  assert.equal(extOverride.params.approvalsReviewer, "auto_review");
});

test("does not overwrite terminal status when registerTurnStart or turn/started runs after turn/completed", async () => {
  const store = createSessionStore();
  store.handleNotification("turn/completed", {
    threadId: "th-race",
    turn: { id: "t-race", status: "failed", error: { message: "bad model" }, items: [] },
  });

  // Late registerTurnStart and late turn/started must NOT reset status back to running
  store.registerTurnStart("th-race", "t-race");
  store.handleNotification("turn/started", { threadId: "th-race", turn: { id: "t-race", status: "inProgress" } });

  assert.equal(store.getActiveTurn("th-race"), null);
  const snap = await store.waitForTurn("th-race", "t-race", 5);
  assert.equal(snap.status, "failed");
  assert.equal(snap.error, "bad model");
});

test("returns empty activity array when activityLimit is 0 and handles non-finite values safely", () => {
  const store = createSessionStore();
  store.registerTurnStart("th-act0", "t-1");
  store.handleNotification("item/completed", {
    threadId: "th-act0",
    turnId: "t-1",
    item: { type: "commandExecution", id: "c1", command: "ls", status: "completed", exitCode: 0 },
  });

  const snapZero = store.getTurnSnapshot("th-act0", { detail: "full", activityLimit: 0 });
  assert.deepEqual(snapZero.activity, []);

  const snapNaN = store.getTurnSnapshot("th-act0", { detail: "full", activityLimit: Number.NaN });
  assert.equal(snapNaN.activity.length, 1);
});

test("formatDiffStat parses unified diff file paths and line counts", () => {
  const diff = [
    "diff --git a/src/a.js b/src/a.js",
    "--- a/src/a.js",
    "+++ b/src/a.js",
    "@@ -1,2 +1,3 @@",
    "-old line",
    "+new line 1",
    "+new line 2",
    "diff --git a/src/b.js b/src/b.js",
    "+++ b/src/b.js",
    "+added",
  ].join("\n");
  assert.deepEqual(formatDiffStat(diff), { files: ["src/a.js", "src/b.js"], additions: 3, deletions: 1 });
  assert.equal(formatDiffStat(""), null);
});

test("compact detail (default) strips null/false/empty boilerplate and summarizes stats without raw activity or full diff", () => {
  const store = createSessionStore();
  store.markThreadLoaded("th-c", { cwd: "/workspace/demo", model: "gpt-6-luna" });
  store.registerTurnStart("th-c", "t-1");
  store.handleNotification("item/completed", {
    threadId: "th-c",
    turnId: "t-1",
    item: { type: "commandExecution", id: "c1", command: "npm test", cwd: "/workspace/demo", status: "completed", exitCode: 0, aggregatedOutput: "ok".repeat(300) },
  });
  store.handleNotification("item/completed", {
    threadId: "th-c",
    turnId: "t-1",
    item: { type: "fileChange", id: "f1", status: "completed", changes: [{ path: "hallo world.py", kind: "add" }] },
  });
  store.handleNotification("turn/diff/updated", {
    threadId: "th-c",
    turnId: "t-1",
    diff: "diff --git a/hallo world.py b/hallo world.py\n+++ b/hallo world.py\n+print('hi')\n",
  });
  store.handleNotification("thread/tokenUsage/updated", {
    threadId: "th-c",
    turnId: "t-1",
    tokenUsage: { total: { totalTokens: 12345 }, last: { totalTokens: 5000 } },
  });
  store.handleNotification("turn/completed", {
    threadId: "th-c",
    turn: { id: "t-1", status: "completed", durationMs: 2500, items: [{ type: "agentMessage", id: "m1", text: "Created hallo world.py." }] },
  });

  const compact = store.getTurnSnapshot("th-c");
  assert.equal(compact.status, "completed");
  assert.equal(compact.reply, "Created hallo world.py.");
  assert.equal("activity" in compact, false);
  assert.equal("diff_summary" in compact, false);
  assert.equal("pending_requests" in compact, false);
  assert.equal("error" in compact, false);
  assert.equal("plan" in compact, false);
  assert.equal("reply_truncated" in compact, false);
  assert.equal("token_usage" in compact, false);
  assert.equal(compact.stats.cmds, 1);
  assert.deepEqual(compact.stats.files, ["hallo world.py"]);
  assert.equal(compact.stats.diff_stat, "1 file (+1/-0)");
  assert.equal(compact.stats.tokens, 12345);
  assert.equal(compact.stats.duration_s, 2.5);

  const full = store.getTurnSnapshot("th-c", { detail: "full" });
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length * 0.5, "compact snapshot should be <50% of full snapshot size");
});

test("compact detail preserves pending_requests and exposes concise last_failed_command on failed turns", () => {
  const store = createSessionStore();
  store.registerTurnStart("th-fail", "t-1");
  store.handleNotification("item/completed", {
    threadId: "th-fail",
    turnId: "t-1",
    item: { type: "commandExecution", id: "c1", command: "python app.py", status: "failed", exitCode: 1, aggregatedOutput: "E".repeat(800) },
  });
  store.registerServerRequest(55, "item/commandExecution/requestApproval", {
    threadId: "th-fail",
    turnId: "t-1",
    command: "git push",
    reason: "needs network",
  });

  const waitingSnap = store.getTurnSnapshot("th-fail");
  assert.equal(waitingSnap.status, "waiting_approval");
  assert.equal(waitingSnap.pending_requests.length, 1);

  store.handleNotification("turn/completed", {
    threadId: "th-fail",
    turn: { id: "t-1", status: "failed", error: { message: "Command failed" }, items: [] },
  });

  const failSnap = store.getTurnSnapshot("th-fail");
  assert.equal(failSnap.status, "failed");
  assert.equal(failSnap.error, "Command failed");
  assert.equal(failSnap.last_failed_command.command, "python app.py");
  assert.equal(failSnap.last_failed_command.exit_code, 1);
  assert.ok(failSnap.last_failed_command.output.length <= 440);
});

test("normal detail returns trimmed compact activity without UUID id or repeated cwd", () => {
  const store = createSessionStore();
  store.registerTurnStart("th-norm", "t-1");
  store.handleNotification("item/completed", {
    threadId: "th-norm",
    turnId: "t-1",
    item: { type: "commandExecution", id: "exec-uuid-1", command: "c".repeat(300), cwd: "/workspace/demo", status: "completed", exitCode: 0, aggregatedOutput: "o".repeat(600) },
  });
  const norm = store.getTurnSnapshot("th-norm", { detail: "normal" });
  assert.equal(norm.activity.length, 1);
  assert.equal("id" in norm.activity[0], false);
  assert.equal("cwd" in norm.activity[0], false);
  assert.ok(norm.activity[0].command.length <= 240);
  assert.ok(norm.activity[0].output.length <= 340);
});

test("incremental cursor emits only reply_delta and new_activity on running polls, then returns authoritative full reply on completion", () => {
  const store = createSessionStore();
  store.registerTurnStart("th-inc", "t-1");

  store.handleNotification("item/agentMessage/delta", { threadId: "th-inc", turnId: "t-1", itemId: "m1", delta: "Step 1..." });
  store.handleNotification("item/completed", {
    threadId: "th-inc",
    turnId: "t-1",
    item: { type: "commandExecution", id: "c1", command: "npm lint", status: "completed", exitCode: 0 },
  });

  const poll1 = store.getTurnSnapshot("th-inc", { incremental: true });
  assert.equal(poll1.status, "running");
  assert.equal(poll1.reply_delta, "Step 1...");
  assert.equal(poll1.new_activity.length, 1);
  assert.equal(poll1.new_activity[0].command, "npm lint");
  assert.equal("reply" in poll1, false);

  // Poll 2 with no new events: must NOT repeat old activity or old reply
  const poll2 = store.getTurnSnapshot("th-inc", { incremental: true });
  assert.equal(poll2.status, "running");
  assert.equal("reply_delta" in poll2, false);
  assert.equal("new_activity" in poll2, false);

  // Poll 3 with new delta + new command
  store.handleNotification("item/agentMessage/delta", { threadId: "th-inc", turnId: "t-1", itemId: "m1", delta: " Step 2..." });
  store.handleNotification("item/completed", {
    threadId: "th-inc",
    turnId: "t-1",
    item: { type: "commandExecution", id: "c2", command: "npm test", status: "completed", exitCode: 0 },
  });
  const poll3 = store.getTurnSnapshot("th-inc", { incremental: true });
  assert.equal(poll3.reply_delta, " Step 2...");
  assert.equal(poll3.new_activity.length, 1);
  assert.equal(poll3.new_activity[0].command, "npm test");

  // Authoritative completion rewrites text: terminal snapshot MUST return full authoritative reply!
  store.handleNotification("turn/completed", {
    threadId: "th-inc",
    turn: { id: "t-1", status: "completed", items: [{ type: "agentMessage", id: "m1", text: "Final rewritten summary." }] },
  });
  const finalSnap = store.getTurnSnapshot("th-inc", { incremental: true });
  assert.equal(finalSnap.status, "completed");
  assert.equal(finalSnap.reply, "Final rewritten summary.");
});

test("waitForCompaction wakes immediately on thread/compacted or contextCompaction item completion", async () => {
  const store = createSessionStore();

  // Case 1: legacy thread/compacted notification
  store.registerCompactionStart("th-cmp-1");
  const p1 = store.waitForCompaction("th-cmp-1", 5);
  setTimeout(() => store.handleNotification("thread/compacted", { threadId: "th-cmp-1", turnId: "tc-1" }), 15);
  const r1 = await p1;
  assert.equal(r1.status, "compacted");

  // Case 2: contextCompaction item/completed notification
  store.registerCompactionStart("th-cmp-2");
  const p2 = store.waitForCompaction("th-cmp-2", 5);
  setTimeout(() => {
    store.handleNotification("item/completed", {
      threadId: "th-cmp-2",
      turnId: "tc-2",
      item: { type: "contextCompaction", id: "cc-1" },
    });
  }, 15);
  const r2 = await p2;
  assert.equal(r2.status, "compacted");
});

test("waitForCompaction waits for active compaction turn/completed so thread is idle before resolving, and reports interrupted/failed accurately", async () => {
  const store = createSessionStore();

  // Case 1: turn/started -> contextCompaction item/completed -> turn/completed arrives later
  store.registerCompactionStart("th-cmp-race");
  store.handleNotification("turn/started", { threadId: "th-cmp-race", turn: { id: "tc-race", status: "inProgress" } });
  const p1 = store.waitForCompaction("th-cmp-race", 5);

  setTimeout(() => {
    store.handleNotification("item/completed", {
      threadId: "th-cmp-race",
      turnId: "tc-race",
      item: { type: "contextCompaction", id: "cc-r" },
    });
  }, 10);
  setTimeout(() => {
    store.handleNotification("turn/completed", {
      threadId: "th-cmp-race",
      turn: { id: "tc-race", status: "completed", items: [] },
    });
  }, 35);

  const r1 = await p1;
  assert.equal(r1.status, "compacted");
  assert.equal(store.getActiveTurn("th-cmp-race"), null, "thread must be idle when waitForCompaction resolves");

  // Case 2: interrupted compaction turn must NOT report status: 'compacted'
  store.registerCompactionStart("th-cmp-int");
  store.handleNotification("turn/started", { threadId: "th-cmp-int", turn: { id: "tc-int", status: "inProgress" } });
  const p2 = store.waitForCompaction("th-cmp-int", 5);
  setTimeout(() => {
    store.handleNotification("turn/completed", {
      threadId: "th-cmp-int",
      turn: { id: "tc-int", status: "interrupted", items: [] },
    });
  }, 10);
  const r2 = await p2;
  assert.equal(r2.status, "interrupted");

  // Case 3: failed turn containing contextCompaction item must report failed, not compacted
  store.registerCompactionStart("th-cmp-fail");
  store.handleNotification("turn/started", { threadId: "th-cmp-fail", turn: { id: "tc-fail", status: "inProgress" } });
  const p3 = store.waitForCompaction("th-cmp-fail", 5);
  setTimeout(() => {
    store.handleNotification("turn/completed", {
      threadId: "th-cmp-fail",
      turn: { id: "tc-fail", status: "failed", error: { message: "compact boom" }, items: [{ type: "contextCompaction", id: "cc-f" }] },
    });
  }, 10);
  const r3 = await p3;
  assert.equal(r3.status, "failed");
  assert.match(r3.error, /compact boom/);
});

test("incremental activity cursor does not swallow unreturned items when activityLimit is 0 or smaller than burst", () => {
  const store = createSessionStore();
  store.registerTurnStart("th-burst", "t-1");
  store.handleNotification("item/completed", {
    threadId: "th-burst",
    turnId: "t-1",
    item: { type: "commandExecution", id: "c1", command: "cmd 1", status: "completed", exitCode: 0 },
  });
  store.handleNotification("item/completed", {
    threadId: "th-burst",
    turnId: "t-1",
    item: { type: "commandExecution", id: "c2", command: "cmd 2", status: "completed", exitCode: 0 },
  });

  // activityLimit: 0 must NOT advance activity cursor
  const peek0 = store.getTurnSnapshot("th-burst", { incremental: true, activityLimit: 0 });
  assert.equal("new_activity" in peek0, false);

  // activityLimit: 1 returns first item and keeps second pending for next poll
  const poll1 = store.getTurnSnapshot("th-burst", { incremental: true, activityLimit: 1 });
  assert.equal(poll1.new_activity.length, 1);
  assert.equal(poll1.new_activity[0].command, "cmd 1");
  assert.equal(poll1.new_activity_remaining, 1);

  const poll2 = store.getTurnSnapshot("th-burst", { incremental: true, activityLimit: 1 });
  assert.equal(poll2.new_activity.length, 1);
  assert.equal(poll2.new_activity[0].command, "cmd 2");
  assert.equal("new_activity_remaining" in poll2, false);
});

test("reports live ctx_tokens and ctx_pct alongside cumulative tokens in stats", () => {
  const store = createSessionStore();
  store.registerTurnStart("th-ctx", "t-1");
  store.handleNotification("thread/tokenUsage/updated", {
    threadId: "th-ctx",
    turnId: "t-1",
    tokenUsage: {
      total: { totalTokens: 90000 },
      last: { totalTokens: 25840 },
      modelContextWindow: 258400,
    },
  });
  store.handleNotification("turn/completed", {
    threadId: "th-ctx",
    turn: { id: "t-1", status: "completed", items: [{ type: "agentMessage", id: "m1", text: "ok" }] },
  });

  const snap = store.getTurnSnapshot("th-ctx");
  assert.equal(snap.stats.ctx_tokens, 25840);
  assert.equal(snap.stats.ctx_pct, 10);
  assert.equal(snap.stats.tokens, 90000);
});

test("non-incremental running snapshot syncs reply cursor so first incremental wait does not repeat initial prefix", () => {
  const store = createSessionStore();
  store.registerTurnStart("th-handoff", "t-1");
  store.handleNotification("item/agentMessage/delta", { threadId: "th-handoff", turnId: "t-1", itemId: "m1", delta: "Initial part." });

  // Simulates codex_send timing out while still running (non-incremental compact snapshot)
  const fromSend = store.getTurnSnapshot("th-handoff", { detail: "compact", incremental: false });
  assert.equal(fromSend.status, "running");
  assert.equal(fromSend.reply, "Initial part.");

  // Next codex_wait (incremental: true) with no new text must NOT repeat "Initial part."
  const firstWaitEmpty = store.getTurnSnapshot("th-handoff", { detail: "compact", incremental: true });
  assert.equal("reply_delta" in firstWaitEmpty, false);

  // Subsequent delta only emits the new suffix
  store.handleNotification("item/agentMessage/delta", { threadId: "th-handoff", turnId: "t-1", itemId: "m1", delta: " Next part." });
  const secondWait = store.getTurnSnapshot("th-handoff", { detail: "compact", incremental: true });
  assert.equal(secondWait.reply_delta, " Next part.");
});

test("late notification for an old completed turn does not overwrite latestTurnId of a running turn", () => {
  const store = createSessionStore();
  store.registerTurnStart("th-late", "turn-1");
  store.handleNotification("turn/completed", {
    threadId: "th-late",
    turn: { id: "turn-1", status: "completed", items: [{ type: "agentMessage", id: "m1", text: "done 1" }] },
  });

  store.registerTurnStart("th-late", "turn-2");
  // Late tokenUsage notification for turn-1 arrives while turn-2 is active
  store.handleNotification("thread/tokenUsage/updated", {
    threadId: "th-late",
    turnId: "turn-1",
    tokenUsage: { total: { totalTokens: 1000 }, last: { totalTokens: 1000 } },
  });

  const active = store.getActiveTurn("th-late");
  assert.ok(active, "turn-2 must remain active");
  assert.equal(active.turnId, "turn-2");
  assert.equal(store.getThreadLiveStatus("th-late"), "running");
});

test("handles thread/closed and thread/status/changed notLoaded by unloading thread and failing active turns", async () => {
  const store = createSessionStore();
  store.markThreadLoaded("th-close", { cwd: "/workspace/demo" });
  store.registerTurnStart("th-close", "t-1");
  const waitP = store.waitForTurn("th-close", "t-1", 5);

  setTimeout(() => {
    store.handleNotification("thread/closed", { threadId: "th-close" });
  }, 10);

  const snap = await waitP;
  assert.equal(store.isThreadLoaded("th-close"), false);
  assert.equal(snap.status, "failed");

  store.markThreadLoaded("th-unload", { cwd: "/workspace/demo" });
  store.handleNotification("thread/status/changed", { threadId: "th-unload", status: { type: "notLoaded" } });
  assert.equal(store.isThreadLoaded("th-unload"), false);
});

test("compaction does not falsely report compacted when an unrelated older turn completes before compaction turn starts", async () => {
  const store = createSessionStore();
  store.registerTurnStart("th-cmp-old", "old-turn");
  store.registerCompactionStart("th-cmp-old");

  // Unrelated old turn completes while compaction hasn't started its own turn or emitted compacted
  store.handleNotification("turn/completed", {
    threadId: "th-cmp-old",
    turn: { id: "old-turn", status: "completed", items: [] },
  });

  assert.equal(store.getCompactionSnapshot("th-cmp-old").status, "running");

  // Now actual compaction event arrives
  store.handleNotification("thread/compacted", { threadId: "th-cmp-old" });
  assert.equal(store.getCompactionSnapshot("th-cmp-old").status, "compacted");
});

test("compact new_activity omits stdout of successful commands to save tokens while keeping failed command output, and stats.files excludes failed fileChange", () => {
  const store = createSessionStore();
  store.registerTurnStart("th-slim", "t-1");
  store.handleNotification("item/completed", {
    threadId: "th-slim",
    turnId: "t-1",
    item: { type: "commandExecution", id: "c-ok", command: "npm test", status: "completed", exitCode: 0, aggregatedOutput: "lots of verbose test output" },
  });
  store.handleNotification("item/completed", {
    threadId: "th-slim",
    turnId: "t-1",
    item: { type: "commandExecution", id: "c-bad", command: "python x.py", status: "failed", exitCode: 1, aggregatedOutput: "python not found" },
  });
  store.handleNotification("item/completed", {
    threadId: "th-slim",
    turnId: "t-1",
    item: { type: "fileChange", id: "f-fail", status: "failed", changes: [{ path: "declined.js", kind: "update" }] },
  });
  store.handleNotification("item/completed", {
    threadId: "th-slim",
    turnId: "t-1",
    item: { type: "fileChange", id: "f-ok", status: "completed", changes: [{ path: "applied.js", kind: "update" }] },
  });

  const poll = store.getTurnSnapshot("th-slim", { detail: "compact", incremental: true });
  const okCmd = poll.new_activity.find((a) => a.command === "npm test");
  const badCmd = poll.new_activity.find((a) => a.command === "python x.py");
  assert.equal("output" in okCmd, false, "compact new_activity should omit output on successful commands");
  assert.match(badCmd.output, /python not found/);
  assert.deepEqual(poll.stats.files, ["applied.js"]);
});

test("omits turns and drift_hint on short turns and emits drift_hint on terminal turn >= 6 without double-counting", () => {
  const store = createSessionStore();
  for (let i = 1; i <= 5; i += 1) {
    const tid = `turn-${i}`;
    store.registerTurnStart("th-drift", tid);
    // Fire duplicate turn/started for turn-1 to prove deduplication
    if (i === 1) {
      store.handleNotification("turn/started", { threadId: "th-drift", turn: { id: tid } });
    }
    store.handleNotification("turn/completed", {
      threadId: "th-drift",
      turn: { id: tid, status: "completed", items: [{ type: "agentMessage", id: `m-${i}`, text: `ok ${i}` }] },
    });
    const snap = store.getTurnSnapshot("th-drift", { detail: "compact" });
    assert.equal(snap.stats?.turns, undefined);
    assert.equal(snap.stats?.drift_hint, undefined);
  }

  // Turn 6: while running, incremental poll must NOT emit drift_hint or turns
  store.registerTurnStart("th-drift", "turn-6");
  store.handleNotification("turn/started", { threadId: "th-drift", turn: { id: "turn-6" } });
  const runningSnap = store.getTurnSnapshot("th-drift", { detail: "compact", incremental: true });
  assert.equal(runningSnap.stats?.turns, undefined);
  assert.equal(runningSnap.stats?.drift_hint, undefined);

  // Once terminal, turn 6 emits turns=6 and drift_hint
  store.handleNotification("turn/completed", {
    threadId: "th-drift",
    turn: { id: "turn-6", status: "completed", items: [{ type: "agentMessage", id: "m-6", text: "ok 6" }] },
  });
  const doneSnap = store.getTurnSnapshot("th-drift", { detail: "compact" });
  assert.equal(doneSnap.stats?.turns, 6);
  assert.match(doneSnap.stats?.drift_hint || "", /compact/i);
  assert.match(doneSnap.stats?.drift_hint || "", /reviewer/i);
});

test("emits drift_hint when terminal ctx_pct >= 55 and resets turn counter after compaction", () => {
  const store = createSessionStore();
  store.registerTurnStart("th-ctx", "t-1");
  store.handleNotification("thread/tokenUsage/updated", {
    threadId: "th-ctx",
    turnId: "t-1",
    tokenUsage: {
      total: { totalTokens: 60000 },
      last: { totalTokens: 60000 },
      modelContextWindow: 100000,
    },
  });
  // Running snapshot does not emit drift_hint
  assert.equal(store.getTurnSnapshot("th-ctx", { detail: "compact", incremental: true }).stats?.drift_hint, undefined);
  store.handleNotification("turn/completed", {
    threadId: "th-ctx",
    turn: { id: "t-1", status: "completed", items: [] },
  });
  const ctxSnap = store.getTurnSnapshot("th-ctx", { detail: "compact" });
  assert.equal(ctxSnap.stats?.ctx_pct, 60);
  assert.equal(ctxSnap.stats?.turns, undefined);
  assert.match(ctxSnap.stats?.drift_hint || "", /60% ctx/i);

  // Compaction resets turn counter and compaction turn itself is not counted
  for (let i = 1; i <= 6; i += 1) {
    store.registerTurnStart("th-cmp-reset", `t-${i}`);
    store.handleNotification("turn/completed", {
      threadId: "th-cmp-reset",
      turn: { id: `t-${i}`, status: "completed", items: [] },
    });
  }
  assert.equal(store.getTurnSnapshot("th-cmp-reset").stats?.turns, 6);

  store.registerCompactionStart("th-cmp-reset");
  store.handleNotification("turn/started", { threadId: "th-cmp-reset", turn: { id: "cmp-turn" } });
  store.handleNotification("thread/compacted", { threadId: "th-cmp-reset" });
  store.handleNotification("turn/completed", {
    threadId: "th-cmp-reset",
    turn: { id: "cmp-turn", status: "completed", items: [] },
  });
  assert.equal(store.getCompactionSnapshot("th-cmp-reset").status, "compacted");

  store.registerTurnStart("th-cmp-reset", "t-after-1");
  store.handleNotification("turn/completed", {
    threadId: "th-cmp-reset",
    turn: { id: "t-after-1", status: "completed", items: [] },
  });
  const postSnap = store.getTurnSnapshot("th-cmp-reset");
  assert.equal(postSnap.stats?.turns, undefined);
  assert.equal(postSnap.stats?.drift_hint, undefined);
});
