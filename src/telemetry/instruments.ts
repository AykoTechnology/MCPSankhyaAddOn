import { type Attributes, type Span, SpanStatusCode, metrics, trace } from "@opentelemetry/api";

/**
 * Instruments and span helpers. They go through the OpenTelemetry API only, which is a no-op until
 * the SDK is started (see otel.ts), so importing this module never costs anything or needs config.
 *
 * Attribute rule: only low-cardinality, non-personal values (tool name, outcome, error code,
 * service name, the pseudonymous user id). Never filters, record contents, tokens or free text.
 */
const tracer = trace.getTracer("mcp-sankhya");

/**
 * Metric instruments are created lazily: the OpenTelemetry metrics API returns permanent no-ops
 * for a meter requested before a provider is registered (unlike tracing), so building them at
 * import time would silently disable metrics. `resetInstruments` is called by startOtel.
 */
function build() {
  const meter = metrics.getMeter("mcp-sankhya");
  return {
    meter,
    toolCalls: meter.createCounter("mcp.tool.calls", {
      description: "Tool calls by tool, outcome and error code.",
    }),
    toolDuration: meter.createHistogram("mcp.tool.duration", {
      unit: "ms",
      description: "End-to-end tool call latency.",
    }),
    toolRecords: meter.createHistogram("mcp.tool.records", {
      description: "Records returned per call.",
    }),
    toolBytes: meter.createHistogram("mcp.tool.bytes", {
      unit: "By",
      description: "Structured response size per call.",
    }),
    cacheRequests: meter.createCounter("mcp.cache.requests", {
      description: "Result cache lookups (hit includes calls that joined an in-flight load).",
    }),
    erpDuration: meter.createHistogram("sankhya.request.duration", {
      unit: "ms",
      description: "Latency of one Get against the Ayko Connect add-on.",
    }),
    authFailures: meter.createCounter("mcp.auth.failures", {
      description: "Rejected requests to /mcp by reason.",
    }),
  };
}

let cached: ReturnType<typeof build> | undefined;
const inst = (): ReturnType<typeof build> => (cached ??= build());

/** Forgets the instruments so the next use binds to the currently registered provider. */
export function resetInstruments(): void {
  cached = undefined;
}

export interface ToolCallObservation {
  tool: string;
  outcome: "ok" | "error";
  errorCode?: string;
  durationMs: number;
  records: number;
  bytes: number;
  cacheHit?: boolean;
}

export function observeToolCall(o: ToolCallObservation): void {
  const base: Attributes = { "mcp.tool": o.tool, "mcp.outcome": o.outcome };
  inst().toolCalls.add(1, o.errorCode ? { ...base, "mcp.error_code": o.errorCode } : base);
  inst().toolDuration.record(o.durationMs, base);
  if (o.outcome === "ok") {
    inst().toolRecords.record(o.records, { "mcp.tool": o.tool });
    inst().toolBytes.record(o.bytes, { "mcp.tool": o.tool });
  }
  if (o.cacheHit !== undefined) {
    inst().cacheRequests.add(1, {
      "mcp.tool": o.tool,
      "mcp.cache.result": o.cacheHit ? "hit" : "miss",
    });
  }
}

export function observeErpRequest(service: string, outcome: "ok" | "error", ms: number): void {
  inst().erpDuration.record(ms, { "sankhya.service": service, "mcp.outcome": outcome });
}

export type AuthFailureReason = "missing_token" | "invalid_token" | "no_profile";

export function observeAuthFailure(reason: AuthFailureReason): void {
  inst().authFailures.add(1, { "mcp.auth.reason": reason });
}

/** Gauges are observed on demand, so the instrumented classes need no metrics code. */
export function registerGauges(sources: {
  circuitState: () => string;
  cacheEntries: () => number;
}): void {
  const { meter } = inst();
  const circuit = meter.createObservableGauge("sankhya.circuit.state", {
    description: "Circuit breaker: 0 closed, 1 half-open, 2 open/isolated.",
  });
  circuit.addCallback((result) => {
    const state = sources.circuitState();
    result.observe(state === "closed" ? 0 : state === "half-open" ? 1 : 2);
  });
  const entries = meter.createObservableGauge("mcp.cache.entries", {
    description: "Entries currently held in the result cache.",
  });
  entries.addCallback((result) => result.observe(sources.cacheEntries()));
}

/** Runs `fn` inside an active span; on failure records only the error code, never the message. */
export async function withSpan<T>(
  name: string,
  attributes: Attributes,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      const code = (error as { code?: unknown } | null)?.code;
      if (typeof code === "string") span.setAttribute("mcp.error_code", code);
      throw error;
    } finally {
      span.end();
    }
  });
}

/** Trace id of the active span ("" when tracing is off), to correlate audit lines with traces. */
export function currentTraceId(): string {
  const ctx = trace.getActiveSpan()?.spanContext();
  return ctx && trace.isSpanContextValid(ctx) ? ctx.traceId : "";
}
