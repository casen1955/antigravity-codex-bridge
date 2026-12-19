# Contributing to Codex Bridge

Contributions are welcome!

## Principles

- **Zero external npm dependencies**: Keep `server/` pure Node.js built-ins so installation stays instant and reliable.
- **Stdout purity**: Never write logs to `process.stdout`; `stdout` is strictly reserved for MCP JSON-RPC frames. Route diagnostics to `process.stderr`.
- **Token & context discipline**: Avoid adding noisy fields to tool responses or bloating MCP tool schemas unnecessarily.
- **Test-driven changes**: Add or update unit tests in `server/test/*.test.mjs` and verify everything passes before opening a PR.

## Running Tests

```bash
node --test server/test/*.test.mjs
```
