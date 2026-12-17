import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type ToolDeps, registerTool } from "./tools/framework.js";
import { productGet } from "./tools/product.js";

export const SERVER_INFO = { name: "mcp-sankhya", version: "0.1.0" } as const;

/** Builds an MCP server with every enabled tool. Cheap: HTTP creates one per request (stateless). */
export function createMcpServer(deps: ToolDeps): McpServer {
  const server = new McpServer(SERVER_INFO);
  registerTool(server, productGet, deps);
  return server;
}
