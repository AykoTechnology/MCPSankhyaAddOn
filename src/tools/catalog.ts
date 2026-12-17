import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import type { Grants } from "../policy/grants.js";
import { type ToolDefinition, type ToolDeps, registerTool } from "./framework.js";
import { productGet } from "./product.js";

export interface ToolEntry {
  name: string;
  /** Output columns the tool can return; a profile may only pick among these. */
  columns: readonly string[];
  register(server: McpServer, deps: ToolDeps, grants: Grants): void;
}

function entry<S extends z.ZodRawShape, I extends z.ZodRawShape>(
  def: ToolDefinition<S, I>,
): ToolEntry {
  return {
    name: def.name,
    columns: Object.keys(def.item),
    register(server, deps, grants) {
      const grant = grants.get(def.name);
      if (grant) registerTool(server, def, deps, grant);
    },
  };
}

export const TOOLS: readonly ToolEntry[] = [entry(productGet)];

export function toolCatalog(): Map<string, readonly string[]> {
  return new Map(TOOLS.map((t) => [t.name, t.columns]));
}

/** Development/test only: every tool with every column. Never used by the HTTP transport. */
export function fullGrants(): Grants {
  return new Map(
    TOOLS.map((t) => [t.name, { fields: new Set(t.columns), maxRecords: undefined, masks: {} }]),
  );
}
