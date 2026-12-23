import fs from "node:fs";
import path from "node:path";

const MAX_WAIT_SECONDS = 45;
const MAX_PREVIEW_CHARS = 160;
const MAX_READ_TURN_COMPACT = 1500;
const MAX_READ_TURN_FULL = 8000;
const LEGACY_V1_APPROVAL_METHODS = new Set(["execCommandApproval", "applyPatchApproval"]);
const VALID_SANDBOXES = new Set(["read-only", "workspace-write", "danger-full-access"]);
const VALID_APPROVAL_POLICIES = new Set(["on-request", "never", "untrusted"]);
const VALID_REVIEWERS = new Set(["user", "auto_review"]);
const VALID_DECISIONS = new Set(["accept", "acceptForSession", "decline", "cancel"]);
const VALID_DETAILS = new Set(["compact", "normal", "full"]);
const VALID_READ_DETAILS = new Set(["compact", "full"]);
const VALID_REASONING_SUMMARIES = new Set(["none", "auto", "concise", "detailed"]);
const VALID_ROLES = new Set(["executor", "reviewer"]);

const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;

export const CONCISE_SUBAGENT_INSTRUCTIONS =
  "You are an executor subagent invoked programmatically by an orchestrator agent, not a human chat UI. " +
  "Be maximally concise: skip greetings, praise, agreement filler, and restating the prompt; minimize exploratory shell calls; " +
  "if a premise or instruction looks flawed, say so plainly; cite file:line or command output for claims and list gaps/unverified assumptions under Blockers instead of smoothing them over; " +
  "if a tool or runtime (e.g. python) is missing/unavailable in the sandbox, stop after 1 check and report it under Blockers instead of retrying paths; " +
  "reply in compact bullets covering Status, Files Changed (paths only), Verification (command + pass/fail + key output), and Blockers (if any).";

export const BLIND_REVIEWER_INSTRUCTIONS =
  "You are an independent, fresh-context blind code/task reviewer invoked by an orchestrator agent. " +
  "Be adversarial, factual, and concise: zero greetings, praise, optimism, or agreement filler; " +
  "assume bugs, regressions, or missing edge cases exist until verified directly from files or read-only commands; " +
  "reply strictly in compact bullets in this order: " +
  "1) Defects (severity-ordered with file:line and concrete failure scenario; list remaining risks/weakest spots before approving, or 'None verified' only after inspecting all targets), " +
  "2) Checks (what you directly inspected/verified vs could not verify), " +
  "3) Verdict (single line: REJECT | FIX | PASS).";

export const TOOLS = [
  {
    name: "codex_send",
    description:
      "Start a new Codex thread or send a follow-up prompt (auto-resumes if unloaded). Waits up to 45s and returns a compact snapshot by default.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Instruction for Codex." },
        thread_id: { type: "string", description: "Existing thread ID to continue; omit for new thread." },
        cwd: { type: "string", description: "Absolute working directory (required for new thread)." },
        images: { type: "array", items: { type: "string" }, description: "Absolute local image file paths." },
        sandbox: { type: "string", enum: ["workspace-write", "read-only", "danger-full-access"] },
        role: {
          type: "string",
          enum: ["executor", "reviewer"],
          description: "New thread preset: 'executor' (default) or 'reviewer' (fresh read-only ephemeral blind review).",
        },
        approval_policy: { type: "string", enum: ["on-request", "never", "untrusted"] },
        approvals_reviewer: { type: "string", enum: ["user", "auto_review"] },
        model: { type: "string", description: "Optional model override." },
        reasoning_effort: { type: "string", description: "Reasoning effort: low | medium | high." },
        reasoning_summary: {
          type: "string",
          enum: ["none", "auto", "concise", "detailed"],
          description: "Reasoning summary mode (default 'none' to save tokens).",
        },
        concise_mode: {
          type: "boolean",
          description: "Inject concise subagent instructions on new thread (default true).",
        },
        developer_instructions: { type: "string", description: "Extra system instructions (new thread only)." },
        ephemeral: { type: "boolean", description: "Do not persist new thread to ~/.codex." },
        detail: {
          type: "string",
          enum: ["compact", "normal", "full"],
          description: "Response verbosity (default 'compact').",
        },
        include_diff: { type: "boolean", description: "Include unified diff (default false unless detail='full')." },
        wait_seconds: { type: "number", minimum: 0, maximum: 45, description: "Wait cap in seconds (default 25)." },
        keep_running_on_cancel: { type: "boolean", description: "Keep Codex running if MCP wait is cancelled." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "codex_wait",
    description:
      "Poll or wait up to 45s for a Codex turn. Defaults to compact incremental deltas (reply_delta + new_activity) to save context.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string" },
        turn_id: { type: "string", description: "Optional turn ID (defaults to latest)." },
        wait_seconds: { type: "number", minimum: 0, maximum: 45, description: "Wait seconds (default 25; 0 = peek)." },
        detail: { type: "string", enum: ["compact", "normal", "full"], description: "Verbosity (default 'compact')." },
        incremental: {
          type: "boolean",
          description: "Return only new deltas while running (default true unless detail='full').",
        },
        include_diff: { type: "boolean", description: "Include unified diff (default false unless detail='full')." },
        activity_limit: { type: "integer", minimum: 0, maximum: 50, description: "Max activity items (default 20)." },
        keep_running_on_cancel: { type: "boolean" },
      },
      required: ["thread_id"],
    },
  },
  {
    name: "codex_steer",
    description: "Steer a currently running Codex turn mid-flight without restarting it.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string" },
        prompt: { type: "string", description: "Steering instruction." },
        turn_id: { type: "string" },
        images: { type: "array", items: { type: "string" } },
        detail: { type: "string", enum: ["compact", "normal", "full"] },
        wait_seconds: { type: "number", minimum: 0, maximum: 45, description: "Wait seconds (default 20)." },
        keep_running_on_cancel: { type: "boolean" },
      },
      required: ["thread_id", "prompt"],
    },
  },
  {
    name: "codex_interrupt",
    description: "Gracefully interrupt a running Codex turn.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string" },
        turn_id: { type: "string" },
        detail: { type: "string", enum: ["compact", "normal", "full"] },
      },
      required: ["thread_id"],
    },
  },
  {
    name: "codex_respond_request",
    description: "Respond to a pending Codex approval or user-input request from pending_requests.",
    inputSchema: {
      type: "object",
      properties: {
        request_id: { type: "string" },
        decision: { type: "string", enum: ["accept", "acceptForSession", "decline", "cancel"] },
        grant_permissions: { type: "boolean" },
        scope: { type: "string", enum: ["turn", "session"] },
        answers: { type: "object", description: "Map of question id -> string | string[] | { answers: string[] }." },
        detail: { type: "string", enum: ["compact", "normal", "full"] },
        wait_seconds: { type: "number", minimum: 0, maximum: 45, description: "Wait seconds (default 20)." },
        keep_running_on_cancel: { type: "boolean" },
      },
      required: ["request_id"],
    },
  },
  {
    name: "codex_compact",
    description: "Compact a Codex thread's conversation context (thread/compact/start) to save tokens on long sessions.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string" },
        wait_seconds: { type: "number", minimum: 0, maximum: 45, description: "Wait seconds (default 20)." },
      },
      required: ["thread_id"],
    },
  },
  {
    name: "codex_list_threads",
    description: "List local Codex threads (default limit 10, truncated previews).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        search: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max threads (default 10)." },
        cursor: { type: "string" },
        archived: { type: "boolean" },
      },
    },
  },
  {
    name: "codex_read_thread",
    description: "Read metadata and recent turns of a Codex thread (default 5 turns, compact text cap).",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string" },
        include_turns: { type: "boolean", description: "Include turns (default true)." },
        max_turns: { type: "integer", minimum: 1, maximum: 50, description: "Recent turns to return (default 5)." },
        detail: { type: "string", enum: ["compact", "full"], description: "Verbosity (default 'compact')." },
      },
      required: ["thread_id"],
    },
  },
  {
    name: "codex_fork_thread",
    description: "Fork an existing Codex thread into a new independent branch.",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: "string" },
        cwd: { type: "string" },
        model: { type: "string" },
        sandbox: { type: "string", enum: ["workspace-write", "read-only", "danger-full-access"] },
        role: {
          type: "string",
          enum: ["executor", "reviewer"],
          description: "New thread preset: 'executor' (default) or 'reviewer' (fresh read-only ephemeral blind review).",
        },
        approval_policy: { type: "string", enum: ["on-request", "never", "untrusted"] },
        approvals_reviewer: { type: "string", enum: ["user", "auto_review"] },
        concise_mode: { type: "boolean" },
        developer_instructions: { type: "string" },
        ephemeral: { type: "boolean" },
      },
      required: ["thread_id"],
    },
  },
  {
    name: "codex_health",
    description: "Check local Codex binary path, connection, login status, available models, and active threads.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

function clampWaitSeconds(val, fallback) {
  if (val === undefined || val === null) return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(MAX_WAIT_SECONDS, num));
}

function mapSandboxToTurnPolicy(sandbox) {
  switch (sandbox) {
    case "read-only":
      return { type: "readOnly" };
    case "workspace-write":
      return { type: "workspaceWrite" };
    case "danger-full-access":
      return { type: "dangerFullAccess" };
    default:
      throw new Error(`Invalid sandbox mode: ${sandbox}`);
  }
}

function normalizeSandboxFromResponse(raw) {
  if (!raw) return undefined;
  if (typeof raw === "string") return raw;
  switch (raw.type) {
    case "readOnly":
      return "read-only";
    case "workspaceWrite":
      return "workspace-write";
    case "dangerFullAccess":
      return "danger-full-access";
    default:
      return undefined;
  }
}

function validateEnum(name, value, allowed) {
  if (value !== undefined && value !== null && !allowed.has(value)) {
    throw new Error(`Invalid ${name}: "${value}". Expected one of: ${Array.from(allowed).join(", ")}.`);
  }
}

function truncateReadText(text, maxChars = MAX_READ_TURN_COMPACT) {
  if (typeof text !== "string" || text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}... [truncated ${omitted} chars]`;
}

function composeDeveloperInstructions(customInstructions, conciseMode, role = "executor") {
  const custom = typeof customInstructions === "string" && customInstructions.trim() ? customInstructions.trim() : null;
  if (conciseMode === false) {
    return custom || undefined;
  }
  const base = role === "reviewer" ? BLIND_REVIEWER_INSTRUCTIONS : CONCISE_SUBAGENT_INSTRUCTIONS;
  return custom ? `${base}\n\n${custom}` : base;
}

function mapV1ReviewDecision(decision) {
  switch (decision) {
    case "accept":
      return "approved";
    case "acceptForSession":
      return "approved_for_session";
    case "decline":
      return { denied: { rejection: "Declined by Antigravity codex-bridge reviewer" } };
    case "cancel":
      return "abort";
    default:
      throw new Error(`Invalid approval decision: ${decision}`);
  }
}

function summarizeStoredTurn(turn, detail = "compact") {
  const items = Array.isArray(turn.items) ? turn.items : [];
  const userTexts = [];
  const assistantTexts = [];
  const actions = [];
  let cmdCount = 0;
  const files = new Set();

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "userMessage") {
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (c?.type === "text" && typeof c.text === "string") userTexts.push(c.text);
        }
      } else if (typeof item.text === "string") {
        userTexts.push(item.text);
      }
    } else if (item.type === "agentMessage" && typeof item.text === "string") {
      assistantTexts.push(item.text);
    } else if (item.type === "commandExecution") {
      cmdCount += 1;
      actions.push({ type: "commandExecution", command: item.command ?? null, exit_code: item.exitCode ?? null });
    } else if (item.type === "fileChange") {
      const fPaths = Array.isArray(item.changes) ? item.changes.map((c) => c.path).filter(Boolean) : [];
      for (const fp of fPaths) files.add(fp);
      actions.push({ type: "fileChange", files: fPaths });
    } else if (item.type === "mcpToolCall") {
      actions.push({ type: "mcpToolCall", server: item.server ?? null, tool: item.tool ?? null });
    }
  }

  const maxChars = detail === "full" ? MAX_READ_TURN_FULL : MAX_READ_TURN_COMPACT;
  const summary = {
    turn_id: turn.id ?? null,
    status: turn.status ?? null,
  };
  const uText = truncateReadText(userTexts.join("\n"), maxChars);
  const aText = truncateReadText(assistantTexts.join("\n\n"), maxChars);
  if (uText) summary.user_prompt = uText;
  if (aText) summary.assistant_reply = aText;

  if (detail === "full") {
    if (actions.length > 0) summary.actions = actions.slice(-20);
  } else {
    if (cmdCount > 0) summary.cmds = cmdCount;
    if (files.size > 0) summary.files = Array.from(files).slice(0, 20);
  }
  if (turn.error) summary.error = turn.error;
  return summary;
}

function normalizeUserInputAnswers(rawAnswers) {
  if (!rawAnswers || typeof rawAnswers !== "object" || Array.isArray(rawAnswers)) {
    throw new Error("codex_respond_request requires an 'answers' object for user_input requests.");
  }
  const normalized = {};
  for (const [qId, val] of Object.entries(rawAnswers)) {
    if (typeof val === "string") {
      normalized[qId] = { answers: [val] };
    } else if (Array.isArray(val)) {
      normalized[qId] = { answers: val.map((v) => String(v)) };
    } else if (val && typeof val === "object" && Array.isArray(val.answers)) {
      normalized[qId] = { answers: val.answers.map((v) => String(v)) };
    } else {
      throw new Error(`Invalid answer value for question "${qId}". Expected string, string[], or { answers: string[] }.`);
    }
  }
  return { answers: normalized };
}

export function createBridgeService(deps) {
  const {
    client,
    store,
    locator,
    existsSync = fs.existsSync,
    statSync = fs.statSync,
  } = deps;

  let cachedModels = null; // { list, complete, fetchedAtMs, serverKey }
  const inFlightThreads = new Set();

  async function withThreadLock(threadId, fn) {
    if (inFlightThreads.has(threadId)) {
      throw new Error(
        `Thread ${threadId} is busy (another start/resume/compact operation is already in progress).`
      );
    }
    inFlightThreads.add(threadId);
    try {
      return await fn();
    } finally {
      inFlightThreads.delete(threadId);
    }
  }

  async function getCachedModels(forceRefresh = false) {
    const status = client.getStatus();
    if (!status.connected) {
      cachedModels = null;
    }
    const serverKey = status.serverInfo?.userAgent || "";
    const now = Date.now();
    if (
      !forceRefresh &&
      cachedModels &&
      cachedModels.serverKey === serverKey &&
      now - cachedModels.fetchedAtMs < MODEL_CACHE_TTL_MS
    ) {
      return cachedModels;
    }

    const list = [];
    let cursor = undefined;
    let complete = false;
    for (let page = 0; page < 5; page += 1) {
      const reqParams = cursor ? { limit: 25, cursor } : { limit: 25 };
      const ml = await client.request("model/list", reqParams);
      const items = Array.isArray(ml?.data) ? ml.data : [];
      for (const m of items) {
        const item = { id: m.id ?? m.model ?? null };
        if (m.displayName) item.display_name = m.displayName;
        if (m.isDefault) item.is_default = true;
        list.push(item);
      }
      cursor = ml?.nextCursor || null;
      if (!cursor) {
        complete = true;
        break;
      }
    }

    cachedModels = {
      list,
      complete,
      fetchedAtMs: Date.now(),
      serverKey: client.getStatus().serverInfo?.userAgent || "",
    };
    return cachedModels;
  }

  function assertExistingDirectory(dirPath, label = "cwd") {
    if (typeof dirPath !== "string" || !dirPath.trim()) {
      throw new Error(`'${label}' is required and must be a non-empty directory path.`);
    }
    if (!path.isAbsolute(dirPath)) {
      throw new Error(`'${label}' must be an absolute directory path: ${dirPath}`);
    }
    if (!existsSync(dirPath)) {
      throw new Error(`'${label}' directory does not exist: ${dirPath}`);
    }
    let stats;
    try {
      stats = statSync(dirPath);
    } catch {
      throw new Error(`Unable to inspect '${label}' path: ${dirPath}`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`'${label}' is not a directory: ${dirPath}`);
    }
  }

  function buildUserInput(prompt, images) {
    if (typeof prompt !== "string" || !prompt.trim()) {
      throw new Error("'prompt' must be a non-empty string.");
    }
    const input = [{ type: "text", text: prompt }];
    if (images !== undefined && images !== null) {
      if (!Array.isArray(images)) {
        throw new Error("'images' must be an array of local file paths.");
      }
      for (const imgPath of images) {
        if (typeof imgPath !== "string" || !imgPath.trim()) {
          throw new Error(`Invalid image file path: ${String(imgPath)}`);
        }
        if (!path.isAbsolute(imgPath)) {
          throw new Error(`Image path must be an absolute file path: ${imgPath}`);
        }
        if (!existsSync(imgPath)) {
          throw new Error(`Image file does not exist: ${imgPath}`);
        }
        let stats;
        try {
          stats = statSync(imgPath);
        } catch {
          throw new Error(`Unable to inspect image file path: ${imgPath}`);
        }
        if (!stats.isFile()) {
          throw new Error(`Image path is not a file: ${imgPath}`);
        }
        input.push({ type: "localImage", path: imgPath });
      }
    }
    return input;
  }

  function assertNotAborted(ctx) {
    if (ctx?.signal?.aborted) {
      throw new Error("Request cancelled by client before Codex turn started.");
    }
  }

  async function ensureThreadResumed(threadId, overrides = {}) {
    if (store.isThreadLoaded(threadId)) return;
    const resume = store.resolveResumePolicy(threadId, overrides);
    const resumed = await client.request("thread/resume", {
      threadId,
      ...resume.params,
    });
    store.markThreadLoaded(threadId, {
      cwd: resumed?.cwd ?? resume.params.cwd,
      model: resumed?.model ?? resume.params.model,
      sandbox: resume.params.sandbox ?? normalizeSandboxFromResponse(resumed?.sandbox),
      approvalPolicy: resumed?.approvalPolicy ?? resume.params.approvalPolicy,
      approvalsReviewer: resumed?.approvalsReviewer ?? resume.params.approvalsReviewer,
    });
  }

  async function waitWithCancellation(threadId, turnId, waitSeconds, keepRunningOnCancel, ctx, extraOpts = {}) {
    const signal = ctx?.signal;
    let interruptedOnCancel = false;
    const triggerInterrupt = () => {
      if (keepRunningOnCancel || interruptedOnCancel) return;
      interruptedOnCancel = true;
      client.request("turn/interrupt", { threadId, turnId }).catch(() => {});
    };

    if (signal?.aborted) {
      triggerInterrupt();
      return store.getTurnSnapshot(threadId, { turnId, ...extraOpts });
    }

    const onAbort = () => triggerInterrupt();
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      return await store.waitForTurn(threadId, turnId, waitSeconds, {
        signal,
        reportProgress: ctx?.reportProgress,
        ...extraOpts,
      });
    } finally {
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  }

  async function handleSend(args, ctx) {
    validateEnum("sandbox", args.sandbox, VALID_SANDBOXES);
    validateEnum("role", args.role, VALID_ROLES);
    validateEnum("approval_policy", args.approval_policy, VALID_APPROVAL_POLICIES);
    validateEnum("approvals_reviewer", args.approvals_reviewer, VALID_REVIEWERS);
    validateEnum("detail", args.detail, VALID_DETAILS);
    validateEnum("reasoning_summary", args.reasoning_summary, VALID_REASONING_SUMMARIES);
    assertNotAborted(ctx);

    const input = buildUserInput(args.prompt, args.images);
    const waitSeconds = clampWaitSeconds(args.wait_seconds, 25);
    const keepRunning = Boolean(args.keep_running_on_cancel);
    const detail = args.detail || "compact";

    let threadId = args.thread_id?.trim() || null;
    const isNewThread = !threadId;

    let fallbackModel = null;
    if (isNewThread) {
      assertExistingDirectory(args.cwd, "cwd");
      const role = args.role || "executor";
      if (role === "reviewer" && args.sandbox !== undefined && args.sandbox !== "read-only") {
        throw new Error(`'role: reviewer' only allows sandbox 'read-only' (received '${args.sandbox}').`);
      }
      const sandbox = args.sandbox ?? (role === "reviewer" ? "read-only" : "workspace-write");
      const approvalPolicy = args.approval_policy ?? "on-request";
      const approvalsReviewer = args.approvals_reviewer ?? "user";

      const startParams = {
        cwd: args.cwd,
        sandbox,
        approvalPolicy,
        approvalsReviewer,
      };
      if (args.model) startParams.model = args.model;
      const devInstructions = composeDeveloperInstructions(args.developer_instructions, args.concise_mode, role);
      if (devInstructions !== undefined) {
        startParams.developerInstructions = devInstructions;
      }
      const effectiveEphemeral = args.ephemeral !== undefined ? Boolean(args.ephemeral) : role === "reviewer" ? true : undefined;
      if (effectiveEphemeral !== undefined) startParams.ephemeral = effectiveEphemeral;

      const started = await client.request("thread/start", startParams);
      threadId = started?.thread?.id;
      if (!threadId) {
        throw new Error("codex thread/start returned no thread.id");
      }

      let effectiveModel = started.model || args.model;
      if (!args.model && effectiveModel) {
        try {
          const modelInfo = await getCachedModels();
          if (
            modelInfo.complete &&
            modelInfo.list.length > 0 &&
            !modelInfo.list.some((m) => m.id === effectiveModel)
          ) {
            const defaultModel = modelInfo.list.find((m) => m.is_default)?.id || modelInfo.list[0]?.id;
            if (defaultModel) {
              fallbackModel = defaultModel;
              effectiveModel = defaultModel;
            }
          }
        } catch {
          // Non-fatal: continue with thread/start default if model/list is unavailable
        }
      }

      store.markThreadLoaded(threadId, {
        cwd: started.cwd || args.cwd,
        model: effectiveModel,
        sandbox: normalizeSandboxFromResponse(started.sandbox) || sandbox,
        approvalPolicy: started.approvalPolicy || approvalPolicy,
        approvalsReviewer: started.approvalsReviewer || approvalsReviewer,
      });
    } else {
      if (args.role !== undefined) {
        if (args.role === "reviewer") {
          throw new Error(
            "'role: reviewer' requires a fresh isolated thread (omit 'thread_id') to prevent shared-context bias."
          );
        }
        throw new Error(
          "'role' cannot be set when continuing an existing thread_id. Start a new thread or use codex_fork_thread."
        );
      }
      if (args.developer_instructions !== undefined) {
        throw new Error(
          "'developer_instructions' cannot be set when continuing an existing thread_id. Start a new thread or use codex_fork_thread."
        );
      }
      if (args.concise_mode !== undefined) {
        throw new Error(
          "'concise_mode' cannot be set when continuing an existing thread_id. Start a new thread or use codex_fork_thread."
        );
      }
      if (args.ephemeral !== undefined) {
        throw new Error(
          "'ephemeral' cannot be set when continuing an existing thread_id. Start a new thread or use codex_fork_thread."
        );
      }
      if (args.cwd !== undefined) {
        assertExistingDirectory(args.cwd, "cwd");
      }
    }

    let turnId;
    const startTurnForExisting = async () => {
      const active = store.getActiveTurn(threadId);
      if (active) {
        throw new Error(
          `Thread ${threadId} already has an active turn (${active.turnId}). Use codex_steer to redirect it, codex_wait to check progress, or codex_interrupt to stop it.`
        );
      }

      await ensureThreadResumed(threadId, {
        cwd: args.cwd,
        model: args.model,
        sandbox: args.sandbox,
        approvalPolicy: args.approval_policy,
        approvalsReviewer: args.approvals_reviewer,
      });

      const turnParams = {
        threadId,
        input,
        summary: args.reasoning_summary ?? "none",
      };
      if (args.reasoning_effort) turnParams.effort = args.reasoning_effort;

      const explicitUpdates = {};
      if (args.cwd) {
        turnParams.cwd = args.cwd;
        explicitUpdates.cwd = args.cwd;
      }
      if (args.model) {
        turnParams.model = args.model;
        explicitUpdates.model = args.model;
      }
      if (args.sandbox) {
        turnParams.sandboxPolicy = mapSandboxToTurnPolicy(args.sandbox);
        explicitUpdates.sandbox = args.sandbox;
      }
      if (args.approval_policy) {
        turnParams.approvalPolicy = args.approval_policy;
        explicitUpdates.approvalPolicy = args.approval_policy;
      }
      if (args.approvals_reviewer) {
        turnParams.approvalsReviewer = args.approvals_reviewer;
        explicitUpdates.approvalsReviewer = args.approvals_reviewer;
      }

      assertNotAborted(ctx);
      const turnRes = await client.request("turn/start", turnParams);
      const newTurnId = turnRes?.turn?.id;
      if (!newTurnId) {
        throw new Error("codex turn/start returned no turn.id");
      }
      // Only persist explicit policy overrides AFTER turn/start succeeds!
      if (Object.keys(explicitUpdates).length > 0) {
        store.updateThreadPolicy(threadId, explicitUpdates);
      }
      store.registerTurnStart(threadId, newTurnId);
      return newTurnId;
    };

    if (!isNewThread) {
      turnId = await withThreadLock(threadId, startTurnForExisting);
    } else {
      const turnParams = {
        threadId,
        input,
        summary: args.reasoning_summary ?? "none",
      };
      if (args.reasoning_effort) turnParams.effort = args.reasoning_effort;
      if (fallbackModel) turnParams.model = fallbackModel;

      assertNotAborted(ctx);
      const turnRes = await client.request("turn/start", turnParams);
      turnId = turnRes?.turn?.id;
      if (!turnId) {
        throw new Error("codex turn/start returned no turn.id");
      }
      store.registerTurnStart(threadId, turnId);
    }

    const snapOpts = { detail };
    if (args.include_diff !== undefined) snapOpts.includeDiff = Boolean(args.include_diff);
    return waitWithCancellation(threadId, turnId, waitSeconds, keepRunning, ctx, snapOpts);
  }

  async function handleWait(args, ctx) {
    const threadId = args.thread_id?.trim();
    if (!threadId) throw new Error("'thread_id' is required.");
    validateEnum("detail", args.detail, VALID_DETAILS);
    const detail = args.detail || "compact";
    const waitSeconds = clampWaitSeconds(args.wait_seconds, 25);
    const keepRunning = Boolean(args.keep_running_on_cancel);
    const incremental = args.incremental !== undefined ? Boolean(args.incremental) : detail !== "full";
    const extraOpts = {
      detail,
      incremental,
      activityLimit: args.activity_limit,
    };
    if (args.include_diff !== undefined) extraOpts.includeDiff = Boolean(args.include_diff);

    const targetTurnId = args.turn_id || store.getActiveTurn(threadId)?.turnId || store.getTurnSnapshot(threadId).turn_id;
    if (!targetTurnId) {
      return store.getTurnSnapshot(threadId, extraOpts);
    }
    return waitWithCancellation(threadId, targetTurnId, waitSeconds, keepRunning, ctx, extraOpts);
  }

  async function handleSteer(args, ctx) {
    const threadId = args.thread_id?.trim();
    if (!threadId) throw new Error("'thread_id' is required.");
    validateEnum("detail", args.detail, VALID_DETAILS);
    const input = buildUserInput(args.prompt, args.images);
    const expectedTurnId = args.turn_id || store.getActiveTurn(threadId)?.turnId;
    if (!expectedTurnId) {
      throw new Error(`No active running turn found for thread ${threadId}. Use codex_send to start a new turn.`);
    }
    const waitSeconds = clampWaitSeconds(args.wait_seconds, 20);
    const keepRunning = Boolean(args.keep_running_on_cancel);
    const detail = args.detail || "compact";
    assertNotAborted(ctx);

    await client.request("turn/steer", {
      threadId,
      expectedTurnId,
      input,
    });

    return waitWithCancellation(threadId, expectedTurnId, waitSeconds, keepRunning, ctx, { detail });
  }

  async function handleInterrupt(args) {
    const threadId = args.thread_id?.trim();
    if (!threadId) throw new Error("'thread_id' is required.");
    validateEnum("detail", args.detail, VALID_DETAILS);
    const detail = args.detail || "compact";
    const turnId = args.turn_id || store.getActiveTurn(threadId)?.turnId;
    if (!turnId) {
      return store.getTurnSnapshot(threadId, { detail });
    }
    await client.request("turn/interrupt", { threadId, turnId });
    return store.waitForTurn(threadId, turnId, 5, { detail });
  }

  async function handleRespondRequest(args, ctx) {
    const requestId = args.request_id?.trim();
    if (!requestId) throw new Error("'request_id' is required.");
    validateEnum("detail", args.detail, VALID_DETAILS);
    const detail = args.detail || "compact";
    const rec = store.getPendingRequest(requestId);
    if (!rec) {
      throw new Error(`No pending request found with request_id "${requestId}". It may have already been resolved.`);
    }

    let responsePayload;
    if (rec.kind === "command_approval" || rec.kind === "file_change_approval" || rec.kind === "approval") {
      validateEnum("decision", args.decision, VALID_DECISIONS);
      if (!args.decision) {
        throw new Error(`'decision' (${Array.from(VALID_DECISIONS).join(" | ")}) is required for ${rec.method}.`);
      }
      responsePayload = LEGACY_V1_APPROVAL_METHODS.has(rec.method)
        ? { decision: mapV1ReviewDecision(args.decision) }
        : { decision: args.decision };
    } else if (rec.kind === "permissions_approval") {
      if (typeof args.grant_permissions !== "boolean") {
        throw new Error("'grant_permissions' (boolean) is required for item/permissions/requestApproval.");
      }
      if (args.grant_permissions) {
        responsePayload = {
          permissions: rec.params?.permissions || {},
          scope: args.scope === "session" ? "session" : "turn",
        };
      } else {
        responsePayload = { permissions: {} };
      }
    } else if (rec.kind === "user_input") {
      responsePayload = normalizeUserInputAnswers(args.answers);
    } else {
      throw new Error(`Unsupported pending request kind: ${rec.kind}`);
    }

    client.sendServerResponse(rec.rpcId, responsePayload);
    store.resolvePendingRequest(requestId);

    const waitSeconds = clampWaitSeconds(args.wait_seconds, 20);
    const keepRunning = Boolean(args.keep_running_on_cancel);
    if (rec.threadId && rec.turnId) {
      return waitWithCancellation(rec.threadId, rec.turnId, waitSeconds, keepRunning, ctx, { detail });
    }
    return { ok: true, request_id: requestId, method: rec.method };
  }

  async function handleCompact(args, ctx) {
    const threadId = args.thread_id?.trim();
    if (!threadId) throw new Error("'thread_id' is required.");
    assertNotAborted(ctx);

    const waitSeconds = clampWaitSeconds(args.wait_seconds, 20);
    await withThreadLock(threadId, async () => {
      const active = store.getActiveTurn(threadId);
      if (active) {
        throw new Error(
          `Cannot compact thread ${threadId}: already has an active turn (${active.turnId}). Wait for completion or interrupt first.`
        );
      }
      if (store.isCompactionRunning(threadId)) {
        throw new Error(`Compaction is already in progress for thread ${threadId}.`);
      }

      await ensureThreadResumed(threadId, {});
      assertNotAborted(ctx);

      store.registerCompactionStart(threadId);
      try {
        await client.request("thread/compact/start", { threadId });
      } catch (err) {
        store.failCompaction(threadId, err instanceof Error ? err.message : String(err));
        throw err;
      }
    });
    return store.waitForCompaction(threadId, waitSeconds, { signal: ctx?.signal });
  }

  async function handleListThreads(args) {
    const limit = Math.max(1, Math.min(50, Number(args.limit ?? 10) || 10));
    const params = { limit, archived: Boolean(args.archived) };
    if (args.cwd) params.cwd = args.cwd;
    if (args.search) params.searchTerm = args.search;
    if (args.cursor) params.cursor = args.cursor;

    const res = await client.request("thread/list", params);
    const items = Array.isArray(res?.data) ? res.data : [];
    const out = {
      threads: items.map((t) => {
        const entry = { id: t.id };
        if (t.name) entry.name = t.name;
        if (t.preview) entry.preview = truncateReadText(t.preview, MAX_PREVIEW_CHARS);
        if (t.cwd) entry.cwd = t.cwd;
        if (t.model) entry.model = t.model;
        if (t.updatedAt) entry.updated_at = t.updatedAt;
        const src = t.source ?? t.threadSource;
        if (src) entry.source = src;
        const live = store.getThreadLiveStatus(t.id);
        if (live !== "idle") entry.live_status = live;
        return entry;
      }),
    };
    if (res?.nextCursor) out.next_cursor = res.nextCursor;
    return out;
  }

  async function handleReadThread(args) {
    const threadId = args.thread_id?.trim();
    if (!threadId) throw new Error("'thread_id' is required.");
    validateEnum("detail", args.detail, VALID_READ_DETAILS);
    const detail = args.detail || "compact";
    const includeTurns = args.include_turns !== false;
    const maxTurns = Math.max(1, Math.min(50, Number(args.max_turns ?? 5) || 5));

    const res = await client.request("thread/read", { threadId, includeTurns });
    const thread = res?.thread || {};
    const allTurns = Array.isArray(thread.turns) ? thread.turns : [];
    const sliced = allTurns.slice(-maxTurns).map((t) => summarizeStoredTurn(t, detail));

    const out = {
      thread_id: thread.id || threadId,
      total_turns: allTurns.length,
      turns: sliced,
    };
    if (thread.name) out.name = thread.name;
    if (thread.cwd) out.cwd = thread.cwd;
    if (thread.model) out.model = thread.model;
    if (thread.status) out.status = thread.status;
    const live = store.getThreadLiveStatus(threadId);
    if (live !== "idle") out.live_status = live;
    return out;
  }

  async function handleForkThread(args, ctx) {
    const threadId = args.thread_id?.trim();
    if (!threadId) throw new Error("'thread_id' is required.");
    validateEnum("sandbox", args.sandbox, VALID_SANDBOXES);
    validateEnum("role", args.role, VALID_ROLES);
    validateEnum("approval_policy", args.approval_policy, VALID_APPROVAL_POLICIES);
    validateEnum("approvals_reviewer", args.approvals_reviewer, VALID_REVIEWERS);
    assertNotAborted(ctx);
    if (args.cwd !== undefined) assertExistingDirectory(args.cwd, "cwd");

    const resolved = store.resolveResumePolicy(threadId, {
      cwd: args.cwd,
      model: args.model,
      sandbox: args.sandbox,
      approvalPolicy: args.approval_policy,
      approvalsReviewer: args.approvals_reviewer,
    });

    const forkParams = {
      threadId,
      ...resolved.params,
    };
    if (args.developer_instructions !== undefined || args.concise_mode !== undefined) {
      const devInstructions = composeDeveloperInstructions(args.developer_instructions, args.concise_mode);
      if (devInstructions !== undefined) {
        forkParams.developerInstructions = devInstructions;
      }
    }
    if (args.ephemeral !== undefined) {
      forkParams.ephemeral = Boolean(args.ephemeral);
    }

    const res = await client.request("thread/fork", forkParams);
    const forkedId = res?.thread?.id;
    if (!forkedId) throw new Error("codex thread/fork returned no thread.id");

    store.markThreadLoaded(forkedId, {
      cwd: res.cwd ?? resolved.params.cwd,
      model: res.model ?? resolved.params.model,
      sandbox: resolved.params.sandbox ?? normalizeSandboxFromResponse(res.sandbox),
      approvalPolicy: res.approvalPolicy ?? resolved.params.approvalPolicy,
      approvalsReviewer: res.approvalsReviewer ?? resolved.params.approvalsReviewer,
    });

    const out = {
      thread_id: forkedId,
      forked_from: threadId,
    };
    if (res.cwd) out.cwd = res.cwd;
    if (res.model) out.model = res.model;
    const normSandbox = normalizeSandboxFromResponse(res.sandbox);
    if (normSandbox) out.sandbox = normSandbox;
    if (res.approvalPolicy) out.approval_policy = res.approvalPolicy;
    if (res.approvalsReviewer) out.approvals_reviewer = res.approvalsReviewer;
    return out;
  }

  async function handleHealth() {
    let resolvedPath = null;
    let connectError = null;
    try {
      resolvedPath = locator.resolve();
      await client.ensureConnected();
    } catch (err) {
      connectError = err instanceof Error ? err.message : String(err);
    }

    const status = client.getStatus();
    let account = null;
    let accountError = null;
    let models = [];
    let modelsError = null;

    if (status.connected) {
      const [accRes, modelsRes] = await Promise.allSettled([
        client.request("account/read", {}),
        getCachedModels(),
      ]);

      if (accRes.status === "fulfilled") {
        const acc = accRes.value;
        account = {
          auth_mode: acc?.account?.type ?? null,
          plan_type: acc?.account?.planType ?? null,
          requires_openai_auth: Boolean(acc?.requiresOpenaiAuth),
        };
      } else {
        accountError = accRes.reason instanceof Error ? accRes.reason.message : String(accRes.reason);
      }

      if (modelsRes.status === "fulfilled") {
        models = modelsRes.value.list;
      } else {
        modelsError = modelsRes.reason instanceof Error ? modelsRes.reason.message : String(modelsRes.reason);
      }
    }

    const out = {
      connected: status.connected,
      codex_path: status.codexPath || resolvedPath,
    };
    if (status.serverInfo?.userAgent) out.server_user_agent = status.serverInfo.userAgent;
    if (status.serverInfo?.codexHome) out.codex_home = status.serverInfo.codexHome;
    if (account) out.account = account;
    if (models.length > 0) out.models = models;
    const activeThreads = store.listActiveThreads();
    if (activeThreads.length > 0) out.active_threads = activeThreads;
    if (status.stderrTail.length > 0) out.stderr_tail = status.stderrTail;
    if (connectError) out.connect_error = connectError;
    if (accountError) out.account_error = accountError;
    if (modelsError) out.models_error = modelsError;
    return out;
  }

  async function callTool(name, args = {}, ctx = {}) {
    switch (name) {
      case "codex_send":
        return handleSend(args, ctx);
      case "codex_wait":
        return handleWait(args, ctx);
      case "codex_steer":
        return handleSteer(args, ctx);
      case "codex_interrupt":
        return handleInterrupt(args);
      case "codex_respond_request":
        return handleRespondRequest(args, ctx);
      case "codex_compact":
        return handleCompact(args, ctx);
      case "codex_list_threads":
        return handleListThreads(args);
      case "codex_read_thread":
        return handleReadThread(args);
      case "codex_fork_thread":
        return handleForkThread(args, ctx);
      case "codex_health":
        return handleHealth();
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  return {
    tools: TOOLS,
    callTool,
  };
}
