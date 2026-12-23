import crypto from "node:crypto";

export const LIMITS = {
  MAX_ACTIVITY: 50,
  DEFAULT_ACTIVITY: 20,
  MAX_CMD_OUTPUT: 1000,
  MAX_DIFF: 12000,
  MAX_REPLY: 64000,
  MAX_DELTA_PREVIEW: 2048,
  COMPACT_CMD: 200,
  COMPACT_CMD_OUTPUT: 300,
  FAILED_CMD_OUTPUT: 400,
  MAX_STATS_FILES: 30,
  MAX_STORED_TURNS: 200,
  DRIFT_TURNS: 6,
  DRIFT_CTX_PCT: 55,
};

const TERMINAL_STATUSES = new Set(["completed", "interrupted", "failed"]);

function truncateText(text, maxChars) {
  if (typeof text !== "string") return { value: text ?? null, truncated: false, total: 0 };
  if (text.length <= maxChars) return { value: text, truncated: false, total: text.length };
  const omitted = text.length - maxChars;
  return {
    value: `${text.slice(0, maxChars)}... [truncated ${omitted} chars]`,
    truncated: true,
    total: text.length,
  };
}

export function formatDiffStat(diffText) {
  if (typeof diffText !== "string" || !diffText.trim()) return null;
  const files = [];
  const seen = new Set();
  let additions = 0;
  let deletions = 0;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (m && m[2] && m[2] !== "/dev/null" && !seen.has(m[2])) {
        seen.add(m[2]);
        files.push(m[2]);
      }
      continue;
    }
    if (line.startsWith("+++ ")) {
      const rawPath = line.slice(4).trim();
      const cleaned = rawPath.startsWith("b/") ? rawPath.slice(2) : rawPath;
      if (cleaned && cleaned !== "/dev/null" && !seen.has(cleaned)) {
        seen.add(cleaned);
        files.push(cleaned);
      }
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("@@")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }

  if (files.length === 0 && additions === 0 && deletions === 0) return null;
  return { files, additions, deletions };
}

function summarizeDiffStat(stat) {
  if (!stat) return null;
  const count = stat.files.length;
  const label = count === 1 ? "1 file" : `${count} files`;
  return `${label} (+${stat.additions}/-${stat.deletions})`;
}

function classifyServerRequestKind(method) {
  switch (method) {
    case "item/tool/requestUserInput":
      return "user_input";
    case "item/commandExecution/requestApproval":
    case "execCommandApproval":
      return "command_approval";
    case "item/fileChange/requestApproval":
    case "applyPatchApproval":
      return "file_change_approval";
    case "item/permissions/requestApproval":
      return "permissions_approval";
    default:
      return "approval";
  }
}

function normalizeTurnStatus(raw) {
  switch (raw) {
    case "completed":
      return "completed";
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
    case "inProgress":
    case "running":
    default:
      return "running";
  }
}

function formatError(err) {
  if (!err) return null;
  if (typeof err === "string") return err;
  if (typeof err.message === "string") return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function trimActivityForCompact(entry, opts = {}) {
  const includeSuccessOutput = opts.includeSuccessOutput !== false;
  const out = { type: entry.type };
  if (entry.status) out.status = entry.status;
  if (entry.type === "commandExecution") {
    if (entry.command) out.command = truncateText(entry.command, LIMITS.COMPACT_CMD).value;
    if (entry.exit_code !== undefined && entry.exit_code !== null) out.exit_code = entry.exit_code;
    const isFailed =
      entry.status === "failed" ||
      (entry.exit_code !== undefined && entry.exit_code !== null && entry.exit_code !== 0);
    if (entry.output && (includeSuccessOutput || isFailed)) {
      out.output = truncateText(entry.output, LIMITS.COMPACT_CMD_OUTPUT).value;
    }
  } else if (entry.type === "fileChange") {
    if (Array.isArray(entry.files) && entry.files.length > 0) {
      out.files = entry.files.map((f) => (typeof f === "string" ? f : f.path)).filter(Boolean);
    }
  } else if (entry.type === "mcpToolCall") {
    if (entry.server) out.server = entry.server;
    if (entry.tool) out.tool = entry.tool;
    if (entry.error) out.error = truncateText(entry.error, LIMITS.COMPACT_CMD_OUTPUT).value;
  } else if (entry.type === "webSearch") {
    if (entry.query) out.query = truncateText(entry.query, LIMITS.COMPACT_CMD).value;
  } else if (entry.type === "plan") {
    if (entry.text) out.text = truncateText(entry.text, LIMITS.COMPACT_CMD_OUTPUT).value;
  }
  return out;
}

function activitySignature(entry) {
  const filesLen = Array.isArray(entry.files) ? entry.files.length : 0;
  const outLen = typeof entry.output === "string" ? entry.output.length : 0;
  return `${entry.type}|${entry.status ?? ""}|${entry.exit_code ?? ""}|${filesLen}|${outLen}`;
}

export function createSessionStore() {
  const loadedThreads = new Set();
  const threadPolicies = new Map(); // threadId -> { cwd, model, sandbox, approvalPolicy, approvalsReviewer }
  const threadMeta = new Map(); // threadId -> { cwd, model, latestTurnId }
  const turns = new Map(); // `${threadId}:${turnId}` -> TurnState
  const pendingRequests = new Map(); // opaque requestId -> PendingRequestRecord
  const waiters = new Set(); // { threadId, turnId, checkAndWake }
  const compactions = new Map(); // threadId -> { status, startedAtMs, completedAtMs, error }
  const compactionWaiters = new Set(); // { threadId, checkAndWake }

  function turnKey(threadId, turnId) {
    return `${threadId}:${turnId}`;
  }

  function ensureThreadMeta(threadId) {
    let meta = threadMeta.get(threadId);
    if (!meta) {
      meta = { cwd: null, model: null, latestTurnId: null, countedTurnIds: new Set() };
      threadMeta.set(threadId, meta);
    }
    return meta;
  }

  function recordThreadTurn(threadId, turnId) {
    if (!threadId || !turnId) return;
    if (isCompactionRunning(threadId)) return;
    ensureThreadMeta(threadId).countedTurnIds.add(turnId);
  }

  function evictOldCompletedTurns() {
    if (turns.size <= LIMITS.MAX_STORED_TURNS) return;
    for (const [key, turn] of turns.entries()) {
      if (turns.size <= LIMITS.MAX_STORED_TURNS) break;
      if (!TERMINAL_STATUSES.has(turn.status)) continue;
      if (threadMeta.get(turn.threadId)?.latestTurnId === turn.turnId) continue;
      turns.delete(key);
    }
  }

  function ensureTurn(threadId, turnId, opts = {}) {
    const key = turnKey(threadId, turnId);
    let turn = turns.get(key);
    if (!turn) {
      turn = {
        threadId,
        turnId,
        status: "running",
        startedAtMs: Date.now(),
        completedAtMs: null,
        durationMs: null,
        messageItems: new Map(), // itemId -> string
        activity: [],
        activityById: new Map(),
        seenCmdIds: new Set(),
        failedCmdIds: new Set(),
        changedFiles: new Set(),
        plan: null,
        diff: null,
        tokenUsage: null,
        error: null,
        cursor: {
          deliveredReply: "",
          deliveredActivitySig: new Map(),
          seq: 0,
        },
      };
      turns.set(key, turn);
      evictOldCompletedTurns();
    }
    const meta = ensureThreadMeta(threadId);
    if (opts.makeLatest || !meta.latestTurnId) {
      meta.latestTurnId = turnId;
    }
    return turn;
  }

  function upsertActivity(turn, itemId, fields) {
    let entry = itemId ? turn.activityById.get(itemId) : null;
    if (!entry) {
      const key = itemId || `act-${turn.cursor.seq++}`;
      entry = { id: itemId || undefined, _key: key, ...fields };
      turn.activity.push(entry);
      if (itemId) turn.activityById.set(itemId, entry);
      while (turn.activity.length > LIMITS.MAX_ACTIVITY) {
        const evicted = turn.activity.shift();
        if (evicted?.id) turn.activityById.delete(evicted.id);
      }
    } else {
      Object.assign(entry, fields);
    }
    return entry;
  }

  function getPendingRequestsFor(threadId, turnId = null) {
    const result = [];
    for (const rec of pendingRequests.values()) {
      if (rec.threadId !== threadId) continue;
      if (turnId && rec.turnId && rec.turnId !== turnId) continue;
      result.push({
        request_id: rec.requestId,
        kind: rec.kind,
        method: rec.method,
        thread_id: rec.threadId,
        turn_id: rec.turnId,
        details: rec.params,
        created_at_ms: rec.createdAtMs,
      });
    }
    return result;
  }

  function computeEffectiveStatus(turn) {
    if (!turn) return "idle";
    if (TERMINAL_STATUSES.has(turn.status)) return turn.status;
    const pending = getPendingRequestsFor(turn.threadId, turn.turnId);
    if (pending.some((p) => p.kind === "user_input")) return "waiting_input";
    if (pending.length > 0) return "waiting_approval";
    return turn.status;
  }

  function isWakeable(threadId, turnId) {
    const turn = turns.get(turnKey(threadId, turnId));
    if (!turn) return false;
    const status = computeEffectiveStatus(turn);
    return TERMINAL_STATUSES.has(status) || status === "waiting_approval" || status === "waiting_input";
  }

  function notifyWaiters(threadId = null, turnId = null) {
    for (const waiter of Array.from(waiters)) {
      if (threadId && waiter.threadId !== threadId) continue;
      if (turnId && waiter.turnId !== turnId) continue;
      waiter.checkAndWake();
    }
  }

  function notifyCompactionWaiters(threadId = null) {
    for (const waiter of Array.from(compactionWaiters)) {
      if (threadId && waiter.threadId !== threadId) continue;
      waiter.checkAndWake();
    }
  }

  function finishCompaction(threadId, status, error = null) {
    const prev = compactions.get(threadId) || { startedAtMs: Date.now() };
    compactions.set(threadId, {
      ...prev,
      status,
      completedAtMs: Date.now(),
      error,
    });
    if (status === "compacted") {
      threadMeta.get(threadId)?.countedTurnIds?.clear();
    }
    notifyCompactionWaiters(threadId);
  }

  function registerCompactionStart(threadId) {
    const priorLatestTurnId = threadMeta.get(threadId)?.latestTurnId || null;
    compactions.set(threadId, {
      status: "running",
      turnId: null,
      ignoredTurnId: priorLatestTurnId,
      sawCompacted: false,
      startedAtMs: Date.now(),
      completedAtMs: null,
      error: null,
    });
  }

  function isCompactionRunning(threadId) {
    return compactions.get(threadId)?.status === "running";
  }

  function failCompaction(threadId, error) {
    finishCompaction(threadId, "failed", error || "Compaction failed");
  }

  function markCompactionEventSeen(threadId) {
    const activeTurn = getActiveTurn(threadId);
    const rec = compactions.get(threadId);
    if (activeTurn) {
      if (rec && rec.status === "running") {
        rec.sawCompacted = true;
        if (!rec.turnId) rec.turnId = activeTurn.turnId;
      }
      return;
    }
    finishCompaction(threadId, "compacted");
  }

  function getCompactionSnapshot(threadId) {
    const rec = compactions.get(threadId);
    if (!rec) {
      return { thread_id: threadId, status: "idle" };
    }
    const now = rec.completedAtMs ?? Date.now();
    const out = {
      thread_id: threadId,
      status: rec.status,
      duration_s: Math.round(((now - rec.startedAtMs) / 1000) * 10) / 10,
    };
    if (rec.error) out.error = rec.error;
    return out;
  }

  function waitForCompaction(threadId, waitSeconds, opts = {}) {
    const isDone = () => {
      const rec = compactions.get(threadId);
      return !rec || rec.status === "compacted" || rec.status === "failed" || rec.status === "interrupted";
    };

    if (!waitSeconds || waitSeconds <= 0 || opts.signal?.aborted || isDone()) {
      return Promise.resolve(getCompactionSnapshot(threadId));
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        compactionWaiters.delete(waiter);
        clearTimeout(timeoutId);
        if (opts.signal) opts.signal.removeEventListener("abort", finish);
        resolve(getCompactionSnapshot(threadId));
      };

      const waiter = {
        threadId,
        checkAndWake: () => {
          if (isDone()) finish();
        },
      };

      const timeoutId = setTimeout(finish, Math.max(1, Math.round(waitSeconds * 1000)));
      compactionWaiters.add(waiter);
      if (opts.signal) opts.signal.addEventListener("abort", finish, { once: true });
      if (isDone() || opts.signal?.aborted) finish();
    });
  }

  function markThreadLoaded(threadId, meta = {}) {
    loadedThreads.add(threadId);
    const info = ensureThreadMeta(threadId);
    if (meta.cwd !== undefined) info.cwd = meta.cwd;
    if (meta.model !== undefined) info.model = meta.model;
    updateThreadPolicy(threadId, meta);
  }

  function isThreadLoaded(threadId) {
    return loadedThreads.has(threadId);
  }

  function getRememberedPolicy(threadId) {
    const p = threadPolicies.get(threadId);
    return p ? { ...p } : null;
  }

  function updateThreadPolicy(threadId, partial = {}) {
    const prev = threadPolicies.get(threadId) || {};
    const next = { ...prev };
    for (const key of ["cwd", "model", "sandbox", "approvalPolicy", "approvalsReviewer"]) {
      if (partial[key] !== undefined && partial[key] !== null) {
        next[key] = partial[key];
      }
    }
    threadPolicies.set(threadId, next);
    const info = ensureThreadMeta(threadId);
    if (next.cwd !== undefined) info.cwd = next.cwd;
    if (next.model !== undefined) info.model = next.model;
  }

  function resolveResumePolicy(threadId, overrides = {}) {
    const remembered = threadPolicies.get(threadId);
    if (remembered) {
      const params = {};
      for (const key of ["cwd", "model", "sandbox", "approvalPolicy", "approvalsReviewer"]) {
        const val = overrides[key] !== undefined ? overrides[key] : remembered[key];
        if (val !== undefined && val !== null) params[key] = val;
      }
      return { isKnownBridgeThread: true, params };
    }

    // External thread: never silently escalate sandbox; enforce safe approval routing unless overridden
    const params = {
      approvalPolicy: overrides.approvalPolicy ?? "on-request",
      approvalsReviewer: overrides.approvalsReviewer ?? "user",
    };
    for (const key of ["cwd", "model", "sandbox"]) {
      if (overrides[key] !== undefined && overrides[key] !== null) {
        params[key] = overrides[key];
      }
    }
    return { isKnownBridgeThread: false, params };
  }

  function registerTurnStart(threadId, turnId) {
    recordThreadTurn(threadId, turnId);
    const turn = ensureTurn(threadId, turnId, { makeLatest: true });
    if (!TERMINAL_STATUSES.has(turn.status)) {
      turn.status = "running";
    }
    return turn;
  }

  function getActiveTurn(threadId) {
    const meta = threadMeta.get(threadId);
    if (!meta?.latestTurnId) return null;
    const turn = turns.get(turnKey(threadId, meta.latestTurnId));
    if (!turn || TERMINAL_STATUSES.has(turn.status)) return null;
    return turn;
  }

  function getThreadLiveStatus(threadId) {
    const active = getActiveTurn(threadId);
    if (!active) return "idle";
    return computeEffectiveStatus(active);
  }

  function listActiveThreads() {
    const out = [];
    for (const [threadId, meta] of threadMeta.entries()) {
      const active = getActiveTurn(threadId);
      const status = active ? computeEffectiveStatus(active) : "idle";
      if (!loadedThreads.has(threadId) && status === "idle") continue;
      out.push({
        thread_id: threadId,
        loaded: loadedThreads.has(threadId),
        status,
        active_turn_id: active ? active.turnId : null,
        latest_turn_id: meta.latestTurnId,
        cwd: meta.cwd,
        model: meta.model,
      });
    }
    return out;
  }

  function ingestItem(turn, item, phase) {
    if (!item || typeof item !== "object") return;
    const id = item.id;
    switch (item.type) {
      case "agentMessage": {
        if (typeof item.text === "string" && (phase === "completed" || !turn.messageItems.has(id))) {
          turn.messageItems.set(id || `agent-${turn.messageItems.size}`, item.text);
        }
        break;
      }
      case "commandExecution": {
        const outInfo =
          typeof item.aggregatedOutput === "string"
            ? truncateText(item.aggregatedOutput, LIMITS.MAX_CMD_OUTPUT)
            : null;
        const status = item.status ?? (phase === "completed" ? "completed" : "inProgress");
        const fields = {
          type: "commandExecution",
          command: item.command ?? null,
          cwd: item.cwd ?? null,
          status,
        };
        if (item.exitCode !== undefined && item.exitCode !== null) fields.exit_code = item.exitCode;
        if (item.durationMs !== undefined && item.durationMs !== null) fields.duration_ms = item.durationMs;
        if (outInfo) fields.output = outInfo.value;
        const entry = upsertActivity(turn, id, fields);
        turn.seenCmdIds.add(entry._key);
        if (status === "failed" || (item.exitCode !== undefined && item.exitCode !== null && item.exitCode !== 0)) {
          turn.failedCmdIds.add(entry._key);
        }
        break;
      }
      case "fileChange": {
        const files = Array.isArray(item.changes)
          ? item.changes.map((c) => ({ path: c.path, kind: c.kind }))
          : [];
        const status = item.status ?? (phase === "completed" ? "completed" : "inProgress");
        if (status === "completed") {
          for (const f of files) {
            if (f.path) turn.changedFiles.add(f.path);
          }
        }
        upsertActivity(turn, id, {
          type: "fileChange",
          status,
          files,
        });
        break;
      }
      case "mcpToolCall": {
        const fields = {
          type: "mcpToolCall",
          server: item.server ?? null,
          tool: item.tool ?? null,
          status: item.status ?? (phase === "completed" ? "completed" : "inProgress"),
        };
        if (item.error) fields.error = formatError(item.error);
        upsertActivity(turn, id, fields);
        break;
      }
      case "webSearch": {
        upsertActivity(turn, id, {
          type: "webSearch",
          query: item.query ?? null,
          status: phase === "completed" ? "completed" : "inProgress",
        });
        break;
      }
      case "plan": {
        if (typeof item.text === "string") {
          upsertActivity(turn, id, {
            type: "plan",
            text: truncateText(item.text, LIMITS.MAX_CMD_OUTPUT).value,
          });
        }
        break;
      }
      case "contextCompaction": {
        if (phase === "completed") {
          markCompactionEventSeen(turn.threadId);
        }
        break;
      }
      default:
        break;
    }
  }

  function handleNotification(method, params = {}) {
    if (!params || typeof params !== "object") return;

    if (method === "serverRequest/resolved") {
      const targetRpcId = params.requestId;
      for (const [reqId, rec] of pendingRequests.entries()) {
        if (String(rec.rpcId) === String(targetRpcId)) {
          pendingRequests.delete(reqId);
          notifyWaiters(rec.threadId, rec.turnId);
        }
      }
      return;
    }

    const threadId = params.threadId;
    if (!threadId) return;

    if (method === "thread/closed" || (method === "thread/status/changed" && (params.status?.type === "notLoaded" || params.status === "notLoaded"))) {
      loadedThreads.delete(threadId);
      const closeReason = "Codex thread was closed/unloaded";
      for (const turn of turns.values()) {
        if (turn.threadId === threadId && !TERMINAL_STATUSES.has(turn.status)) {
          turn.status = "failed";
          turn.completedAtMs = Date.now();
          turn.error = closeReason;
        }
      }
      for (const [reqId, rec] of pendingRequests.entries()) {
        if (rec.threadId === threadId) {
          pendingRequests.delete(reqId);
        }
      }
      if (compactions.get(threadId)?.status === "running") {
        finishCompaction(threadId, "failed", closeReason);
      }
      notifyWaiters(threadId);
      return;
    }

    if (method === "thread/compacted") {
      markCompactionEventSeen(threadId);
      return;
    }

    if (method === "turn/started" && params.turn?.id) {
      const activeCompaction = compactions.get(threadId);
      const isCompactionTurn =
        activeCompaction &&
        activeCompaction.status === "running" &&
        params.turn.id !== activeCompaction.ignoredTurnId;
      if (!isCompactionTurn) {
        recordThreadTurn(threadId, params.turn.id);
      }
      const turn = ensureTurn(threadId, params.turn.id, { makeLatest: true });
      if (!TERMINAL_STATUSES.has(turn.status)) {
        turn.status = "running";
      }
      if (isCompactionTurn && !activeCompaction.turnId) {
        activeCompaction.turnId = params.turn.id;
      }
      return;
    }

    if (method === "turn/completed" && params.turn?.id) {
      const turn = ensureTurn(threadId, params.turn.id);
      turn.status = normalizeTurnStatus(params.turn.status);
      turn.completedAtMs = Date.now();
      if (typeof params.turn.durationMs === "number") {
        turn.durationMs = params.turn.durationMs;
      }
      if (params.turn.error) {
        turn.error = formatError(params.turn.error);
      }
      if (Array.isArray(params.turn.items)) {
        for (const item of params.turn.items) {
          if (item?.type === "agentMessage") {
            ingestItem(turn, item, "completed");
          }
        }
      }
      // Resolve running compaction ONLY for the correlated compaction turn (never an unrelated prior turn)
      const activeCompaction = compactions.get(threadId);
      const isCorrelatedCompactionTurn =
        activeCompaction &&
        activeCompaction.status === "running" &&
        turn.turnId !== activeCompaction.ignoredTurnId &&
        (activeCompaction.turnId === turn.turnId || activeCompaction.sawCompacted);
      if (isCorrelatedCompactionTurn) {
        if (turn.status === "failed") {
          finishCompaction(threadId, "failed", turn.error || "Compaction failed");
        } else if (turn.status === "interrupted") {
          finishCompaction(threadId, "interrupted", turn.error || null);
        } else {
          finishCompaction(threadId, "compacted");
        }
      }
      // Clear stale pending requests belonging to this completed turn
      for (const [reqId, rec] of pendingRequests.entries()) {
        if (rec.threadId === threadId && rec.turnId === turn.turnId) {
          pendingRequests.delete(reqId);
        }
      }
      notifyWaiters(threadId, turn.turnId);
      evictOldCompletedTurns();
      return;
    }

    if (method === "item/completed" && params.item?.type === "contextCompaction") {
      markCompactionEventSeen(threadId);
      return;
    }

    const turnId = params.turnId || threadMeta.get(threadId)?.latestTurnId;
    if (!turnId) return;
    const turn = ensureTurn(threadId, turnId);

    switch (method) {
      case "item/agentMessage/delta": {
        const itemId = params.itemId || "default";
        const prev = turn.messageItems.get(itemId) || "";
        turn.messageItems.set(itemId, prev + (params.delta || ""));
        break;
      }
      case "item/started": {
        ingestItem(turn, params.item, "started");
        break;
      }
      case "item/completed": {
        ingestItem(turn, params.item, "completed");
        break;
      }
      case "item/commandExecution/outputDelta": {
        const itemId = params.itemId;
        if (itemId) {
          const entry = upsertActivity(turn, itemId, { type: "commandExecution" });
          turn.seenCmdIds.add(entry._key);
          const next = (entry._rawPreview || "") + (params.delta || "");
          entry._rawPreview =
            next.length > LIMITS.MAX_DELTA_PREVIEW ? next.slice(-LIMITS.MAX_DELTA_PREVIEW) : next;
          entry.output = truncateText(entry._rawPreview, LIMITS.MAX_CMD_OUTPUT).value;
        }
        break;
      }
      case "item/fileChange/outputDelta": {
        const itemId = params.itemId;
        if (itemId) {
          const entry = upsertActivity(turn, itemId, { type: "fileChange" });
          const next = (entry._rawPreview || "") + (params.delta || "");
          entry._rawPreview =
            next.length > LIMITS.MAX_DELTA_PREVIEW ? next.slice(-LIMITS.MAX_DELTA_PREVIEW) : next;
        }
        break;
      }
      case "turn/diff/updated": {
        if (typeof params.diff === "string") {
          turn.diff = params.diff;
        }
        break;
      }
      case "turn/plan/updated": {
        turn.plan = {
          explanation: params.explanation ?? null,
          steps: Array.isArray(params.plan) ? params.plan : [],
        };
        break;
      }
      case "thread/tokenUsage/updated": {
        turn.tokenUsage = params.tokenUsage ?? null;
        break;
      }
      case "error": {
        if (!params.willRetry) {
          turn.error = formatError(params.error);
        }
        break;
      }
      default:
        break;
    }
  }

  function registerServerRequest(rpcId, method, params = {}) {
    const threadId = params?.threadId || params?.conversationId || null;
    const turnId = params?.turnId || (threadId ? threadMeta.get(threadId)?.latestTurnId : null) || null;
    if (threadId && turnId) {
      ensureTurn(threadId, turnId);
    }
    const requestId = `req_${crypto.randomBytes(6).toString("hex")}`;
    const record = {
      requestId,
      rpcId,
      method,
      kind: classifyServerRequestKind(method),
      threadId,
      turnId,
      params,
      createdAtMs: Date.now(),
    };
    pendingRequests.set(requestId, record);
    if (threadId) {
      notifyWaiters(threadId, turnId);
    }
    return record;
  }

  function getPendingRequest(requestId) {
    return pendingRequests.get(requestId) || null;
  }

  function resolvePendingRequest(requestId) {
    const rec = pendingRequests.get(requestId) || null;
    if (rec) {
      pendingRequests.delete(requestId);
    }
    return rec;
  }

  function onAppServerDisconnected(reason) {
    loadedThreads.clear();
    pendingRequests.clear();
    const message = reason || "codex app-server disconnected unexpectedly";
    for (const turn of turns.values()) {
      if (!TERMINAL_STATUSES.has(turn.status)) {
        turn.status = "failed";
        turn.completedAtMs = Date.now();
        turn.error = message;
      }
    }
    for (const [threadId, rec] of compactions.entries()) {
      if (rec.status === "running") {
        finishCompaction(threadId, "failed", message);
      }
    }
    notifyWaiters();
  }

  function buildStats(turn, now, { isTerminal = false } = {}) {
    const stats = {};
    if (turn.seenCmdIds.size > 0) stats.cmds = turn.seenCmdIds.size;
    if (turn.failedCmdIds.size > 0) stats.failed_cmds = turn.failedCmdIds.size;

    const diffStat = formatDiffStat(turn.diff);
    const fileSet = new Set(turn.changedFiles);
    if (diffStat) {
      for (const f of diffStat.files) fileSet.add(f);
    }
    if (fileSet.size > 0) {
      const allFiles = Array.from(fileSet);
      stats.files = allFiles.slice(0, LIMITS.MAX_STATS_FILES);
      if (allFiles.length > LIMITS.MAX_STATS_FILES) {
        stats.files_omitted = allFiles.length - LIMITS.MAX_STATS_FILES;
      }
    }
    if (diffStat) {
      stats.diff_stat = summarizeDiffStat(diffStat);
    }
    const totalTokens = turn.tokenUsage?.total?.totalTokens ?? turn.tokenUsage?.last?.totalTokens;
    if (typeof totalTokens === "number" && totalTokens > 0) {
      stats.tokens = totalTokens;
    }
    const lastTokens = turn.tokenUsage?.last?.totalTokens;
    if (typeof lastTokens === "number" && lastTokens > 0) {
      stats.ctx_tokens = lastTokens;
      const ctxWindow = turn.tokenUsage?.modelContextWindow;
      if (typeof ctxWindow === "number" && ctxWindow > 0) {
        stats.ctx_pct = Math.round((lastTokens / ctxWindow) * 1000) / 10;
      }
    }
    const ms = turn.durationMs ?? Math.max(0, now - turn.startedAtMs);
    if (ms > 0) {
      stats.duration_s = Math.round((ms / 1000) * 10) / 10;
    }
    if (isTerminal) {
      const turnCount = threadMeta.get(turn.threadId)?.countedTurnIds?.size || 0;
      const ctxPct = typeof stats.ctx_pct === "number" ? stats.ctx_pct : 0;
      const highTurns = turnCount >= LIMITS.DRIFT_TURNS;
      const highCtx = ctxPct >= LIMITS.DRIFT_CTX_PCT;
      if (highTurns || highCtx) {
        if (highTurns) stats.turns = turnCount;
        const reasons = [];
        if (highTurns) reasons.push(`${turnCount} turns`);
        if (highCtx) reasons.push(`${ctxPct}% ctx`);
        stats.drift_hint = `Long thread (${reasons.join(", ")}): compact, start a fresh thread for the next phase, or run role='reviewer' for blind review.`;
      }
    }
    return Object.keys(stats).length > 0 ? stats : null;
  }

  function findLastFailedCommand(turn) {
    for (let i = turn.activity.length - 1; i >= 0; i -= 1) {
      const a = turn.activity[i];
      if (a.type !== "commandExecution") continue;
      if (a.status === "failed" || (a.exit_code !== undefined && a.exit_code !== null && a.exit_code !== 0)) {
        const summary = {
          command: a.command ? truncateText(a.command, LIMITS.COMPACT_CMD).value : null,
        };
        if (a.exit_code !== undefined && a.exit_code !== null) summary.exit_code = a.exit_code;
        if (a.output) summary.output = truncateText(a.output, LIMITS.FAILED_CMD_OUTPUT).value;
        return summary;
      }
    }
    return null;
  }

  function getTurnSnapshot(threadId, opts = {}) {
    const detail = opts.detail || "compact";
    const meta = threadMeta.get(threadId) || { cwd: null, model: null, latestTurnId: null };
    const targetTurnId = opts.turnId || meta.latestTurnId;
    const turn = targetTurnId ? turns.get(turnKey(threadId, targetTurnId)) : null;

    if (!turn) {
      const pending = getPendingRequestsFor(threadId);
      if (detail === "full") {
        return {
          thread_id: threadId,
          turn_id: targetTurnId || null,
          status: "idle",
          cwd: meta.cwd,
          model: meta.model,
          reply: "",
          reply_truncated: false,
          pending_requests: pending,
          activity: [],
          plan: null,
          diff_summary: null,
          diff_truncated: false,
          diff_total_chars: 0,
          token_usage: null,
          elapsed_ms: 0,
          duration_ms: null,
          error: null,
        };
      }
      const idleSnap = { thread_id: threadId, status: "idle" };
      if (targetTurnId) idleSnap.turn_id = targetTurnId;
      if (pending.length > 0) idleSnap.pending_requests = pending;
      return idleSnap;
    }

    const effectiveStatus = computeEffectiveStatus(turn);
    const isTerminal = TERMINAL_STATUSES.has(effectiveStatus);
    const includeDiff =
      opts.includeDiff !== undefined ? Boolean(opts.includeDiff) : detail === "full";
    const rawLimit = opts.activityLimit ?? LIMITS.DEFAULT_ACTIVITY;
    const finiteLimit = Number.isFinite(Number(rawLimit)) ? Math.trunc(Number(rawLimit)) : LIMITS.DEFAULT_ACTIVITY;
    const activityLimit = Math.max(0, Math.min(LIMITS.MAX_ACTIVITY, finiteLimit));

    const rawReply = Array.from(turn.messageItems.values()).filter(Boolean).join("\n\n");
    const replyInfo = truncateText(rawReply, LIMITS.MAX_REPLY);
    const pending = getPendingRequestsFor(threadId, turn.turnId);
    const now = turn.completedAtMs ?? Date.now();

    const diffInfo =
      includeDiff && typeof turn.diff === "string"
        ? truncateText(turn.diff, LIMITS.MAX_DIFF)
        : { value: null, truncated: false, total: typeof turn.diff === "string" ? turn.diff.length : 0 };

    if (detail === "full") {
      const cleanActivity =
        activityLimit === 0
          ? []
          : turn.activity.slice(-activityLimit).map(({ _rawPreview, _key, ...rest }) => rest);

      return {
        thread_id: threadId,
        turn_id: turn.turnId,
        status: effectiveStatus,
        cwd: meta.cwd,
        model: meta.model,
        reply: replyInfo.value || "",
        reply_truncated: replyInfo.truncated,
        pending_requests: pending,
        activity: cleanActivity,
        plan: turn.plan,
        diff_summary: diffInfo.value,
        diff_truncated: diffInfo.truncated,
        diff_total_chars: diffInfo.total,
        token_usage: turn.tokenUsage,
        elapsed_ms: Math.max(0, now - turn.startedAtMs),
        duration_ms: turn.durationMs,
        error: turn.error,
      };
    }

    // Compact or Normal detail (strips null/false/empty boilerplate)
    const snap = {
      thread_id: threadId,
      turn_id: turn.turnId,
      status: effectiveStatus,
    };

    const useIncremental = Boolean(opts.incremental) && !isTerminal;

    if (useIncremental) {
      // Emit only NEW reply delta and NEW/changed activity items while running
      const prevDelivered = turn.cursor.deliveredReply;
      let delta = "";
      if (rawReply.startsWith(prevDelivered)) {
        delta = rawReply.slice(prevDelivered.length);
      } else {
        delta = rawReply;
      }
      turn.cursor.deliveredReply = rawReply;
      if (delta) {
        const deltaInfo = truncateText(delta, LIMITS.MAX_REPLY);
        snap.reply_delta = deltaInfo.value;
        if (deltaInfo.truncated) snap.reply_truncated = true;
      }

      if (activityLimit > 0) {
        const changed = [];
        for (const entry of turn.activity) {
          const sig = activitySignature(entry);
          if (turn.cursor.deliveredActivitySig.get(entry._key) !== sig) {
            changed.push({ entry, sig });
          }
        }
        if (changed.length > 0) {
          const batch = changed.slice(0, activityLimit);
          for (const item of batch) {
            turn.cursor.deliveredActivitySig.set(item.entry._key, item.sig);
          }
          snap.new_activity = batch.map((item) =>
            trimActivityForCompact(item.entry, { includeSuccessOutput: detail !== "compact" })
          );
          if (changed.length > activityLimit) {
            snap.new_activity_remaining = changed.length - activityLimit;
          }
        }
      }
    } else {
      // Non-incremental or terminal turn: return authoritative reply
      if (replyInfo.value) {
        snap.reply = replyInfo.value;
        if (replyInfo.truncated) snap.reply_truncated = true;
      } else if (isTerminal) {
        snap.reply = "";
      }

      if (detail === "normal" && activityLimit > 0 && turn.activity.length > 0) {
        const slice = turn.activity.slice(-activityLimit);
        snap.activity = slice.map(trimActivityForCompact);
        if (!isTerminal && opts.syncCursor !== false) {
          for (const entry of slice) {
            turn.cursor.deliveredActivitySig.set(entry._key, activitySignature(entry));
          }
        }
      }

      // Keep reply cursor synced on non-incremental running snapshots so subsequent codex_wait does not repeat the prefix
      if (!isTerminal && opts.syncCursor !== false && rawReply) {
        turn.cursor.deliveredReply = rawReply;
      }
    }

    if (pending.length > 0) {
      snap.pending_requests = pending;
    }

    if (detail === "normal" && turn.plan) {
      snap.plan = turn.plan;
    }

    if (includeDiff && diffInfo.value) {
      snap.diff_summary = diffInfo.value;
      if (diffInfo.truncated) {
        snap.diff_truncated = true;
        snap.diff_total_chars = diffInfo.total;
      }
    }

    const stats = buildStats(turn, now, { isTerminal });
    if (stats) {
      snap.stats = stats;
    }

    if (turn.error) {
      snap.error = turn.error;
    }

    if (effectiveStatus === "failed" && detail === "compact") {
      const failedCmd = findLastFailedCommand(turn);
      if (failedCmd) {
        snap.last_failed_command = failedCmd;
      }
    }

    return snap;
  }

  function waitForTurn(threadId, turnId, waitSeconds, opts = {}) {
    const snapOpts = {
      turnId,
      detail: opts.detail,
      includeDiff: opts.includeDiff,
      activityLimit: opts.activityLimit,
      incremental: opts.incremental,
    };

    if (!waitSeconds || waitSeconds <= 0 || opts.signal?.aborted || isWakeable(threadId, turnId)) {
      return Promise.resolve(getTurnSnapshot(threadId, snapOpts));
    }

    const heartbeatMs = opts.heartbeatMs ?? 5000;
    const reportProgress = typeof opts.reportProgress === "function" ? opts.reportProgress : null;

    return new Promise((resolve) => {
      let settled = false;
      let tick = 0;

      const finish = () => {
        if (settled) return;
        settled = true;
        waiters.delete(waiter);
        clearTimeout(timeoutId);
        if (heartbeatId) clearInterval(heartbeatId);
        if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
        resolve(getTurnSnapshot(threadId, snapOpts));
      };

      const onAbort = () => finish();

      const waiter = {
        threadId,
        turnId,
        checkAndWake: () => {
          if (isWakeable(threadId, turnId)) {
            finish();
          }
        },
      };

      const timeoutId = setTimeout(finish, Math.max(1, Math.round(waitSeconds * 1000)));
      const heartbeatId = reportProgress
        ? setInterval(() => {
            tick += 1;
            const turn = turns.get(turnKey(threadId, turnId));
            const elapsedSec = turn ? Math.round((Date.now() - turn.startedAtMs) / 1000) : 0;
            const actCount = turn ? turn.activity.length : 0;
            reportProgress(
              tick,
              undefined,
              `Codex running (${elapsedSec}s elapsed, ${actCount} actions)`
            );
          }, heartbeatMs)
        : null;

      waiters.add(waiter);
      if (opts.signal) {
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
      // Final re-check in case event arrived synchronously
      if (isWakeable(threadId, turnId) || opts.signal?.aborted) {
        finish();
      }
    });
  }

  return {
    markThreadLoaded,
    isThreadLoaded,
    getRememberedPolicy,
    updateThreadPolicy,
    resolveResumePolicy,
    registerTurnStart,
    getActiveTurn,
    getThreadLiveStatus,
    listActiveThreads,
    registerCompactionStart,
    isCompactionRunning,
    failCompaction,
    getCompactionSnapshot,
    waitForCompaction,
    handleNotification,
    registerServerRequest,
    getPendingRequest,
    resolvePendingRequest,
    onAppServerDisconnected,
    getTurnSnapshot,
    waitForTurn,
  };
}
