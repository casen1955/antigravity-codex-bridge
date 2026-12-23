# Codex Bridge

A small, zero-dependency Antigravity plugin that lets Google Antigravity talk directly to your local OpenAI Codex app.

The idea is simple: let Antigravity handle the planning, architecture, and review, and hand off the actual coding, shell commands, or second-opinion code reviews to your local Codex instance. It runs over `codex app-server --stdio` and reuses whatever `~/.codex` login, config, and local thread history you already have.

## Why I built this

Running Codex as a subagent from Antigravity is surprisingly useful, especially when you want one model to plan and verify while another grinds through edits and tests. A few annoyances shaped how this plugin works:

- **Token burn adds up fast.** Streaming raw app-server events and full command output back into Antigravity's context window gets expensive quickly. By default, responses come back as compact zero-indent JSON with incremental polling (`reply_delta` and `new_activity`), omit noisy stdout on successful commands, disable reasoning summaries, and let Antigravity trigger native `thread/compact/start` when a Codex thread gets heavy (`ctx_pct`).
- **Windows Store Codex updates move the binary path.** Instead of hardcoding a versioned MSIX path, the locator reads `~/.codex/config.toml` first (sub-millisecond), then falls back to querying `OpenAI.Codex` MSIX packages on Windows or scanning `PATH`.
- **Long turns shouldn't hit MCP timeouts.** Waits are capped at 45 seconds with MCP progress heartbeats, so Antigravity can check in, steer a turn mid-flight (`codex_steer`), or interrupt it cleanly (`codex_interrupt`).
- **Long threads drift and turn into mutual-praise echo chambers.** When two agents share context across too many turns, they stop challenging each other. `codex_send` supports `role: "reviewer"` which mechanically refuses `thread_id` and writable sandboxes, forces a clean `read-only` + `ephemeral` thread, and injects an adversarial blind-review prompt (`Defects` -> `Checks` -> `Verdict: REJECT | FIX | PASS`). On normal threads, once `turns >= 6` or `ctx_pct >= 55`, terminal `stats` include a one-line `drift_hint` (zero extra bytes on short turns).
- **No `npm install`.** Everything is plain Node.js ESM (`>= 20`) with zero external dependencies.

## How it fits together

```text
Antigravity (planner / reviewer)
    │  MCP over stdio (compact JSON, progress & cancel support)
    ▼
codex-bridge (Node.js >= 20, zero dependencies)
  ├── server/codex-locator.mjs      # ~/.codex/config.toml -> Windows MSIX -> PATH
  ├── server/mcp-protocol.mjs       # NDJSON / Content-Length stdio framing + abort hooks
  ├── server/app-server-client.mjs  # Persistent `codex app-server --stdio` JSON-RPC client
  ├── server/session-store.mjs      # Compact snapshots, incremental cursors, ctx_pct, compaction
  └── server/bridge-service.mjs     # 10 MCP tools, per-thread locking, approval routing
    │  NDJSON JSON-RPC 2.0
    ▼
Local OpenAI Codex (`codex app-server --stdio`)
  └── Shares your ~/.codex auth, config.toml, and local threads
```

## Requirements

- **Google Antigravity**
- **Node.js 20+** on your `PATH`
- **OpenAI Codex** installed and signed in locally (Windows Store Codex Desktop app, or the Codex CLI on Windows / macOS / Linux)

## Install

Clone this repo straight into Antigravity's plugins folder (`~/.gemini/config/plugins/codex-bridge`):

**Windows (PowerShell):**

```powershell
git clone https://github.com/casen1955/antigravity-codex-bridge.git "$env:USERPROFILE\.gemini\config\plugins\codex-bridge"
```

**macOS / Linux:**

```bash
git clone https://github.com/casen1955/antigravity-codex-bridge.git ~/.gemini/config/plugins/codex-bridge
```

No build step or package install is needed. Open a new Antigravity conversation (or reload MCP servers via **Additional Options (...) > MCP Servers**) and test it with something like:

> Check my local Codex connection and ask it to review uncommitted changes in read-only mode.

### Using a custom `codex` binary path

If auto-detection doesn't find your binary, point `CODEX_BRIDGE_BIN` to it in `mcp_config.json`:

```json
{
  "mcpServers": {
    "codex-bridge": {
      "command": "node",
      "args": ["server/index.mjs"],
      "env": {
        "CODEX_BRIDGE_BIN": "/path/to/codex"
      }
    }
  }
}
```

## Available tools

| Tool | What it does |
| :--- | :--- |
| `codex_send` | Start a new thread (requires an absolute `cwd`) or continue an existing one. Defaults to `detail: "compact"`, `concise_mode: true`, `reasoning_summary: "none"`, and `role: "executor"`. Use `role: "reviewer"` (no `thread_id`) for a fresh read-only ephemeral blind review. |
| `codex_wait` | Peek (`wait_seconds: 0`) or wait up to 45s for progress/completion. Uses an incremental cursor by default so running turns only return new output. |
| `codex_steer` | Send a mid-turn correction while Codex is still working. |
| `codex_interrupt` | Stop an active turn cleanly. |
| `codex_respond_request` | Approve/decline escalated actions or answer Codex questions. |
| `codex_compact` | Run `thread/compact/start` on an idle thread to trim Codex's own context window. |
| `codex_list_threads` | List local threads stored under `~/.codex`. |
| `codex_read_thread` | Read recent turns from a thread (defaults to the last 5 in compact form; supports `detail: "full"`). |
| `codex_fork_thread` | Fork an existing thread into a separate branch. |
| `codex_health` | Check the resolved `codex` binary, login state, available models, and active bridge threads. |

It also ships with a `drive-codex` skill (`skills/drive-codex/SKILL.md`) that tells Antigravity how to write short, file-path-based briefs, pick reasonable `reasoning_effort` levels, reset threads across phases, run fresh `role: "reviewer"` blind checks, review escalations before approving them, and compact long threads.

## Safety defaults

- New threads require an explicit absolute `cwd` and default to `sandbox: "workspace-write"`, `approval_policy: "on-request"`, and `approvals_reviewer: "user"`.
- Pending approval or user-input requests are always forwarded in full, even in `compact` mode.
- If Antigravity cancels an in-flight `codex_send` / `codex_wait`, the bridge interrupts the Codex turn by default so it doesn't keep editing files behind your back (pass `keep_running_on_cancel: true` if you want it to keep going).

## Running tests

The test suite uses Node's built-in `node:test` runner and runs on Windows, macOS, and Linux:

```bash
node --test
```

## Caveats

- Independent community plugin — not affiliated with Google or OpenAI.
- Built on Codex's local `app-server --stdio` JSON-RPC interface, which OpenAI currently labels experimental. Upstream Codex updates may occasionally require protocol tweaks.

## License

[MIT](LICENSE)
