import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerResources } from "./resources/index.js";
import { registerPrompts } from "./resources/prompts.js";
import type { Grants } from "./policy/grants.js";
import { TOOLS } from "./tools/catalog.js";
import type { ToolDeps } from "./tools/framework.js";

export const SERVER_INFO = { name: "mcp-sankhya", version: "0.2.0" } as const;

/**
 * One server per request (stateless). Only the tools the principal was granted are registered, so
 * an ungranted tool does not appear in `tools/list` and cannot be called.
 */
export function createMcpServer(deps: ToolDeps, grants: Grants): McpServer {
  const server = new McpServer(SERVER_INFO);
  for (const tool of TOOLS) tool.register(server, deps, grants);
  registerResources(server, grants);
  registerPrompts(server, grants);
  return server;
}
