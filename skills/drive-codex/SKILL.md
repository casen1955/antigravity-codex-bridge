---
name: drive-codex
description: Drive the user's local OpenAI Codex app as Antigravity's executor subagent via the codex-bridge MCP tools. Use whenever the user asks Antigravity to send messages to Codex, delegate coding/execution/review tasks to Codex, act as the architect/planner while Codex executes, check Codex progress, steer or stop a running Codex task, compact Codex context, or inspect/continue local Codex threads.
---

# Drive Local Codex (`codex-bridge`)

You are the **Architect / Orchestrator**. Local **Codex** (via `codex-bridge` MCP) is your **Executor Subagent** sharing the user's `~/.codex` login, config, and workspace.

## Tools (10)

- `codex_send`: Start a new thread (requires absolute `cwd`) or continue `thread_id`. Defaults to `detail: "compact"`, `concise_mode: true`, `reasoning_summary: "none"`.
- `codex_wait`: Poll or wait up to 45s (`wait_seconds: 0` = instant peek). Defaults to `detail: "compact"` + `incremental: true` (returns only `reply_delta` & `new_activity` while running).
- `codex_steer`: Redirect a **running** turn mid-flight without restarting.
- `codex_interrupt`: Gracefully stop a running turn.
- `codex_respond_request`: Approve/decline pending escalations or answer Codex user-input questions.
- `codex_compact`: Trigger native `thread/compact/start` on an idle thread to shrink Codex's own history between milestones.
- `codex_list_threads` / `codex_read_thread` / `codex_fork_thread`: Browse, inspect (default 5 turns, compact), or fork local threads.
- `codex_health`: Check binary path, connectivity, login status, available models, and active bridge threads.

## Architect -> Executor Workflow

### 1. Write Terse, Self-Contained Briefs (Save Tokens on Both Sides)
- Pass **file paths + line numbers + exact constraints + verification command** — never paste large code blocks Codex can read itself.
- Always pass an explicit absolute `cwd` on new threads (`sandbox: "workspace-write"` for coding, `"read-only"` for research/review).
- Match `reasoning_effort` to task complexity:
  - `"low"` — small edits, file lookups, quick checks.
  - `"medium"` — routine feature coding and bug fixes.
  - `"high"` — complex debugging, architecture, or multi-file refactors.
- Keep `concise_mode: true` and `reasoning_summary: "none"` (defaults) unless you specifically need human-readable prose or reasoning summaries.

### 2. Monitor, Steer, and Stay Compact on Long Tasks
- Keep default `detail: "compact"` during normal execution and polling (`codex_wait` only sends incremental deltas while running, then the full authoritative `reply` + `stats` once terminal).
- Only request `detail: "normal"`, `detail: "full"`, or `include_diff: true` when you actually need command logs or raw unified diffs.
- If `status === "running"`: inspect `new_activity` / `reply_delta` -> call `codex_wait` if on track, `codex_steer` if drifting, or `codex_interrupt` if stuck.
- On long multi-turn threads (e.g., when `stats.ctx_pct >= 55` or `stats.ctx_tokens >= 100000`, or when switching to a new milestone), call `codex_compact` before sending the next major task.

### 3. Review Escalations and Questions Safely
New and resumed external threads default to `approval_policy: "on-request"` and `approvals_reviewer: "user"`. `pending_requests` is always returned in full even in `compact` mode.
- **Never rubber-stamp risky escalations.** Inspect `pending_requests[].details` carefully.
- **Ask the human user first** before approving destructive commands (`rm`, `git push`, `git reset --hard`), out-of-workspace writes, global installs, or unexpected network access.
- For `waiting_input`, answer directly if settled by user intent; otherwise ask the user and relay via `codex_respond_request`.

### 4. Verify Independently Before Reporting Done
- When `status === "completed"`, inspect changed files (`stats.files`) and run/verify build or test checks yourself before claiming completion.
- If fixes are needed, send concise review feedback to the same `thread_id` via `codex_send`.

### 5. Parallel Delegation
- For independent tasks in disjoint directories: launch each with `codex_send(..., wait_seconds: 0)` and coordinate via `codex_wait`. Never run two `workspace-write` threads on overlapping files.

### 6. Troubleshooting
- On connection or binary errors, call `codex_health` first.
- On unsupported-model errors (e.g., `~/.codex/config.toml` pins a model unavailable on the current ChatGPT plan), call `codex_health` to pick an available model (prefer `is_default: true`) and pass it explicitly via `model`.
