import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { stripBlocked } from "../data/sanitize.js";
import { ToolError } from "../sankhya/errors.js";
import type { SankhyaClient } from "../sankhya/client.js";
import { type ServiceKey, resolveService } from "../sankhya/services.js";
import { type ResultCache, cacheKey } from "../guards/cache.js";
import type { UsageLimiter } from "../guards/limits.js";
import type { Auditor } from "../telemetry/audit.js";
import { currentTraceId, observeToolCall, withSpan } from "../telemetry/instruments.js";
import { type Grant, applyMask } from "../policy/grants.js";

export const MAX_RESPONSE_BYTES = 25_600;

export interface ToolDeps {
  client: SankhyaClient;
  auditor: Auditor;
  limits: UsageLimiter;
  cache: ResultCache;
  /** Id of the authenticated user (never the token). */
  actor: () => string;
}

/** "exactly one of these groups of keys must be provided" (a group is AND-ed). */
export type FilterRule = { exactlyOneOf: string[][] };

export interface ToolDefinition<Shape extends z.ZodRawShape, Item extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  service: ServiceKey;
  input: Shape;
  filters: FilterRule;
  toRequest: (input: z.infer<z.ZodObject<Shape>>) => Record<string, unknown>;
  item: Item;
  project: (
    record: Record<string, unknown>,
    input: z.infer<z.ZodObject<Shape>>,
  ) => z.infer<z.ZodObject<Item>>;
  /**
   * ERP columns `project` reads ("CODPROD", or "child.COLUMN" for child collections). Used by the
   * column-coverage check against real responses; a unit test keeps it in sync with `project`.
   */
  sources: readonly string[];
  /**
   * Subset of `sources` that some ERP instances do not return (for example an older add-on
   * version). The projection yields null for them, and the coverage check reports instead of
   * failing when they are absent.
   */
  optionalSources?: readonly string[];
  maxRecords: number;
  /** How long a projected result may be reused (0 = never). */
  cacheTtlMs: number;
  summarize: (count: number) => string;
}

const isSet = (v: unknown): boolean => v !== undefined && v !== null && v !== "";

/** Pure and I/O-free: rejects a call before it can reach the ERP (security test #3). */
export function checkFilters(input: Record<string, unknown>, rule: FilterRule): void {
  const complete = rule.exactlyOneOf.filter((group) => group.every((k) => isSet(input[k])));
  // codParc + codContato also satisfies the smaller [codParc] group: keep the most specific one.
  const present = complete.filter(
    (g) => !complete.some((o) => o !== g && g.length < o.length && g.every((k) => o.includes(k))),
  );
  if (present.length === 0) {
    const options = rule.exactlyOneOf.map((g) => g.join(" + ")).join(" or ");
    throw new ToolError("INVALID_INPUT", `Provide a filter: ${options}.`);
  }
  const used = rule.exactlyOneOf.flat().filter((k) => isSet(input[k]));
  const usedGroups = new Set(present.flat());
  if (present.length > 1 || used.some((k) => !usedGroups.has(k))) {
    throw new ToolError(
      "INVALID_INPUT",
      `Provide only one filter, not several: ${used.join(", ")}.`,
    );
  }
}

/**
 * What the audit trail hashes: only the identifying filter keys the caller actually set. Option
 * flags (includeContacts, ...) are left out, so "who looked up CPF X" is answered by recomputing
 * the HMAC of just that filter, whatever else the call asked for.
 */
export function auditFilters(
  input: Record<string, unknown>,
  rule: FilterRule,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of rule.exactlyOneOf.flat()) {
    if (isSet(input[key])) out[key] = input[key];
  }
  return out;
}

/** Keeps only granted fields and applies the profile's masks. */
function restrict<T extends Record<string, unknown>>(item: T, grant: Grant): T {
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(item)) {
    if (!grant.fields.has(field)) continue;
    const mask = grant.masks[field];
    if (mask) out[field] = applyMask(mask, value);
    else if (Array.isArray(value))
      out[field] = value.map((child) => restrictChild(field, child, grant));
    else out[field] = value;
  }
  return out as T;
}

/** Child rows (e.g. contacts) take masks keyed "<field>.<column>". */
function restrictChild(field: string, child: unknown, grant: Grant): unknown {
  if (typeof child !== "object" || child === null) return child;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(child)) {
    const mask = grant.masks[`${field}.${key}`];
    out[key] = mask ? applyMask(mask, value) : value;
  }
  return out;
}

function errorResult(error: ToolError): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: `${error.code}: ${error.message}` }],
  };
}

export function registerTool<S extends z.ZodRawShape, I extends z.ZodRawShape>(
  server: McpServer,
  def: ToolDefinition<S, I>,
  deps: ToolDeps,
  grant: Grant,
): void {
  // The output schema only declares the fields this user may see.
  const granted = Object.fromEntries(
    Object.entries(def.item).filter(([field]) => grant.fields.has(field)),
  ) as I;
  const maxRecords = Math.min(def.maxRecords, grant.maxRecords ?? def.maxRecords);
  const outputShape = {
    items: z.array(z.object(granted)),
    total: z.number().int(),
    truncated: z.boolean(),
    source: z.object({ service: z.string(), queriedAt: z.string() }),
  };

  // The SDK's registerTool overloads cannot infer generic Zod shapes; this narrow, local cast is
  // the only place types are loosened. Input is still validated by the SDK against `def.input`.
  const register = server.registerTool.bind(server) as unknown as (
    name: string,
    config: object,
    handler: (args: Record<string, unknown>) => Promise<CallToolResult>,
  ) => void;

  register(
    def.name,
    {
      title: def.title,
      description: def.description,
      inputSchema: def.input,
      outputSchema: outputShape,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (rawInput): Promise<CallToolResult> =>
      withSpan(
        "mcp.tool.call",
        { "mcp.tool": def.name, "enduser.pseudo.id": deps.actor() },
        async (span): Promise<CallToolResult> => {
          const started = Date.now();
          let records = 0;
          let bytes = 0;
          let truncated = false;
          let cacheHit: boolean | undefined;
          const finish = (outcome: "ok" | "error", errorCode?: string): void => {
            const latencyMs = Date.now() - started;
            span.setAttributes({
              "mcp.outcome": outcome,
              "mcp.records": records,
              "mcp.bytes": bytes,
              ...(cacheHit === undefined ? {} : { "mcp.cache.hit": cacheHit }),
              ...(errorCode ? { "mcp.error_code": errorCode } : {}),
            });
            deps.auditor.record({
              tool: def.name,
              actor: deps.actor(),
              filters: auditFilters(rawInput, def.filters),
              records,
              bytes,
              truncated,
              ...(cacheHit === undefined ? {} : { cacheHit }),
              outcome,
              ...(errorCode ? { errorCode } : {}),
              latencyMs,
              traceId: currentTraceId(),
            });
            observeToolCall({
              tool: def.name,
              outcome,
              ...(errorCode ? { errorCode } : {}),
              durationMs: latencyMs,
              records,
              bytes,
              ...(cacheHit === undefined ? {} : { cacheHit }),
            });
          };
          try {
            checkFilters(rawInput, def.filters);
            const request = def.toRequest(rawInput as z.infer<z.ZodObject<S>>);
            const actor = deps.actor();
            // Rate and daily budget are charged on every call, cache hit or not.
            deps.limits.admit(actor);

            // What is cached is the projection BEFORE the user's grant/masks (see ResultCache), so
            // one entry serves every profile and restriction runs again on each response.
            let loaded = false;
            const full = await deps.cache.getOrLoad(
              cacheKey(def.name, rawInput),
              def.cacheTtlMs,
              () =>
                deps.limits.withSlot(actor, async () => {
                  loaded = true;
                  const rows = await deps.client.get(def.service, request);
                  // Defence in depth: drop credentials/restricted keys before projecting anything.
                  return (stripBlocked(rows) as Record<string, unknown>[]).map((r) =>
                    def.project(r, rawInput as z.infer<z.ZodObject<S>>),
                  );
                }),
            );
            cacheHit = def.cacheTtlMs > 0 ? !loaded : undefined;
            const projected = full.map((item) => restrict(item, grant));
            const total = projected.length;
            let items = projected.slice(0, maxRecords);
            truncated = items.length < total;
            while (
              items.length > 1 &&
              Buffer.byteLength(JSON.stringify(items)) > MAX_RESPONSE_BYTES
            ) {
              items = items.slice(0, -1);
              truncated = true;
            }

            const structuredContent = {
              items,
              total,
              truncated,
              source: {
                service: resolveService(def.service),
                queriedAt: new Date().toISOString(),
              },
            };
            records = items.length;
            bytes = Buffer.byteLength(JSON.stringify(structuredContent));
            finish("ok");
            const note = truncated ? " Result truncated: refine the filter." : "";
            return {
              content: [{ type: "text", text: `${def.summarize(total)}${note}` }],
              structuredContent,
            };
          } catch (error) {
            const toolError =
              error instanceof ToolError
                ? error
                : new ToolError("ERP_UNAVAILABLE", "Unexpected error while querying the ERP.");
            finish("error", toolError.code);
            return errorResult(toolError);
          }
        },
      ),
  );
}
