import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createApp } from "./app.js";
import { createMcpServer } from "./server.js";

// Local development transport only (e.g. MCP Inspector, Claude Code). Not for production.
const app = createApp();
const server = createMcpServer(app.deps);
await server.connect(new StdioServerTransport());
app.logger.info("stdio transport ready");

const stop = (): void => {
  void app.shutdown().finally(() => process.exit(0));
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
