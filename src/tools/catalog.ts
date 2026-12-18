import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Grants } from "../policy/grants.js";
import { type ToolDefinition, type ToolDeps, registerTool } from "./framework.js";
import { businessGroupGet } from "./business-group.js";
import { contactGet } from "./contact.js";
import { contractGet } from "./contract.js";
import { opportunityGet } from "./opportunity.js";
import { partnerGet } from "./partner.js";
import { productGet } from "./product.js";
import { sellerGet } from "./seller.js";
import { serviceGet } from "./service.js";

export interface ToolEntry {
  name: string;
  /** Output columns the tool can return; a profile may only pick among these. */
  columns: readonly string[];
  maxRecords: number;
  /** Zod object of the tool input, for tests and the evaluation dataset checks. */
  inputSchema: z.ZodObject<z.ZodRawShape>;
  /** ERP columns read by the projection (see ToolDefinition.sources). */
  sources: readonly string[];
  /** Subset of `sources` that some ERP instances do not return (see ToolDefinition). */
  optionalSources: readonly string[];
  /** Projection exposed for tests and column-coverage checks (input is not validated here). */
  project(record: Record<string, unknown>, input: Record<string, unknown>): unknown;
  register(server: McpServer, deps: ToolDeps, grants: Grants): void;
}

function entry<S extends z.ZodRawShape, I extends z.ZodRawShape>(
  def: ToolDefinition<S, I>,
): ToolEntry {
  return {
    name: def.name,
    columns: Object.keys(def.item),
    maxRecords: def.maxRecords,
    inputSchema: z.object(def.input),
    sources: def.sources,
    optionalSources: def.optionalSources ?? [],
    project: (record, input) => def.project(record, input as z.infer<z.ZodObject<S>>),
    register(server, deps, grants) {
      const grant = grants.get(def.name);
      if (grant) registerTool(server, def, deps, grant);
    },
  };
}

export const TOOLS: readonly ToolEntry[] = [
  entry(partnerGet),
  entry(contactGet),
  entry(productGet),
  entry(serviceGet),
  entry(businessGroupGet),
  entry(contractGet),
  entry(opportunityGet),
  entry(sellerGet),
];

export function toolCatalog(): Map<string, readonly string[]> {
  return new Map(TOOLS.map((t) => [t.name, t.columns]));
}

/** Development/test only: every tool with every column. Never used by the HTTP transport. */
export function fullGrants(): Grants {
  return new Map(
    TOOLS.map((t) => [t.name, { fields: new Set(t.columns), maxRecords: undefined, masks: {} }]),
  );
}
