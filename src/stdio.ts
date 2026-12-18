import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createApp } from "./app.js";
import { createMcpServer } from "./server.js";
import { fullGrants } from "./tools/catalog.js";

// Local development transport only (MCP Inspector, Claude Code on the developer's machine).
// There is no network listener, so the OS user is the credential; it is refused outside dev.
const app = await createApp();
if (app.config.env !== "dev")
  throw new Error("The stdio transport is only available with MCP_ENV=dev.");
const server = createMcpServer({ ...app.deps, actor: () => "local-stdio" }, fullGrants());
await server.connect(new StdioServerTransport());
app.logger.info("stdio transport ready");

const stop = (): void => {
  void app.shutdown().finally(() => process.exit(0));
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
