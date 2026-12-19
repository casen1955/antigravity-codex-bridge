import { createCodexLocator } from "./codex-locator.mjs";
import { createSessionStore } from "./session-store.mjs";
import { createAppServerClient } from "./app-server-client.mjs";
import { createBridgeService } from "./bridge-service.mjs";
import { createMcpServer } from "./mcp-protocol.mjs";

const log = (msg) => process.stderr.write(`[codex-bridge] ${msg}\n`);

const locator = createCodexLocator();
const store = createSessionStore();
const client = createAppServerClient({
  locator,
  onNotification: (method, params) => store.handleNotification(method, params),
  onServerRequest: (rpcId, method, params) => store.registerServerRequest(rpcId, method, params),
  onDisconnect: (reason) => store.onAppServerDisconnected(reason),
  log,
});
const bridge = createBridgeService({ client, store, locator });

const mcpServer = createMcpServer({
  name: "codex-bridge",
  version: "0.4.0",
  tools: bridge.tools,
  callTool: bridge.callTool,
  onInitialized: () => {
    void client.ensureConnected().catch(() => {});
  },
  onShutdown: async () => {
    await client.close();
  },
  log,
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    void mcpServer.stop().finally(() => process.exit(0));
  });
}

process.on("uncaughtException", (err) => {
  log(`Fatal uncaught exception: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  void mcpServer.stop().finally(() => process.exit(1));
});

process.on("unhandledRejection", (reason) => {
  log(`Unhandled rejection: ${reason instanceof Error ? reason.stack || reason.message : String(reason)}`);
});

mcpServer.start();
