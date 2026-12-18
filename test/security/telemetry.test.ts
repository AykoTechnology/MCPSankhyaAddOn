import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { InMemoryMetricExporter, AggregationTemporality } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config/env.js";
import type { SankhyaClient } from "../../src/sankhya/client.js";
import { createMcpServer } from "../../src/server.js";
import { Auditor, fileAuditSink } from "../../src/telemetry/audit.js";
import { registerGauges } from "../../src/telemetry/instruments.js";
import { createLogger } from "../../src/telemetry/logger.js";
import { type OtelHandle, startOtel } from "../../src/telemetry/otel.js";
import { fullGrants } from "../../src/tools/catalog.js";
import { testGuards } from "../helpers.js";

const KEY = "0123456789abcdef0123456789abcdef";
const SECRET_FILTER = "12345678000190"; // a CNPJ-like value that must never appear in telemetry
const ROW = { CODPROD: 5, DESCRPROD: "Thing", REFERENCIA: "T-1", ATIVO: "S" };

const spans = new InMemorySpanExporter();
const metricsOut = new InMemoryMetricExporter(AggregationTemporality.DELTA);
let otel: OtelHandle;
let dir: string;

// The OpenTelemetry API binds instruments to the first provider it sees (one SDK per process, as
// in production), so the SDK starts once per file and the exporters are reset between tests.
beforeAll(() => {
  otel = startOtel(
    {
      endpoint: undefined,
      serviceName: "mcp-sankhya-test",
      environment: "test",
      sampleRatio: 1,
      metricIntervalMs: 3_600_000,
    },
    { spanExporter: spans, metricExporter: metricsOut, synchronous: true },
  );
});

afterAll(async () => {
  await otel.shutdown();
});

beforeEach(() => {
  spans.reset();
  metricsOut.reset();
  dir = mkdtempSync(join(tmpdir(), "mcp-audit-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function harness(opts: { auditFile?: string; failWith?: Error } = {}) {
  const get = vi.fn(() => (opts.failWith ? Promise.reject(opts.failWith) : Promise.resolve([ROW])));
  const auditor = new Auditor(
    createLogger("silent"),
    KEY,
    opts.auditFile ? fileAuditSink(opts.auditFile) : undefined,
  );
  const deps = {
    client: { get } as unknown as SankhyaClient,
    auditor,
    actor: () => "user-1",
    ...testGuards(),
  };
  const server = createMcpServer(deps, fullGrants());
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, auditor, deps };
}

async function collectMetrics() {
  await otel.flush();
  return metricsOut.getMetrics().flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics));
}

describe("tracing and metrics", () => {
  it("emits a tool-call span with operational attributes and no filter values", async () => {
    const { client } = await harness();
    await client.callTool({ name: "sankhya_product_get", arguments: { codProd: 5 } });

    const span = spans.getFinishedSpans().find((s) => s.name === "mcp.tool.call");
    expect(span).toBeDefined();
    expect(span?.attributes).toMatchObject({
      "mcp.tool": "sankhya_product_get",
      "mcp.outcome": "ok",
      "mcp.records": 1,
    });
    // The whole telemetry payload is free of the filter value and of record contents.
    const dump = JSON.stringify(spans.getFinishedSpans().map((s) => s.attributes));
    expect(dump).not.toContain("Thing");
    expect(dump).not.toContain("T-1");
  });

  it("records failures by error code only, never the message", async () => {
    const { client } = await harness();
    // Missing filter -> INVALID_INPUT before reaching the ERP.
    await client.callTool({ name: "sankhya_product_get", arguments: {} });
    const span = spans.getFinishedSpans().find((s) => s.name === "mcp.tool.call");
    expect(span?.attributes["mcp.outcome"]).toBe("error");
    expect(span?.attributes["mcp.error_code"]).toBe("INVALID_INPUT");

    const calls = (await collectMetrics()).find((m) => m.descriptor.name === "mcp.tool.calls");
    const point = calls?.dataPoints.find((p) => p.attributes["mcp.error_code"] === "INVALID_INPUT");
    expect(point?.value).toBe(1);
  });

  it("counts cache hits and misses per tool", async () => {
    const { client } = await harness();
    for (let i = 0; i < 3; i++) {
      await client.callTool({ name: "sankhya_product_get", arguments: { codProd: 5 } });
    }
    const cache = (await collectMetrics()).find((m) => m.descriptor.name === "mcp.cache.requests");
    const by = (r: string) =>
      cache?.dataPoints.find((p) => p.attributes["mcp.cache.result"] === r)?.value;
    expect(by("miss")).toBe(1);
    expect(by("hit")).toBe(2);
  });

  it("exposes circuit and cache gauges without any extra instrumentation in the classes", async () => {
    registerGauges({ circuitState: () => "open", cacheEntries: () => 7 });
    const all = await collectMetrics();
    const circuit = all.find((m) => m.descriptor.name === "sankhya.circuit.state");
    expect(circuit?.dataPoints[0]?.value).toBe(2);
    const entries = all.find((m) => m.descriptor.name === "mcp.cache.entries");
    expect(entries?.dataPoints[0]?.value).toBe(7);
  });
});

describe("audit stream", () => {
  it("writes append-only JSON lines to its own file, with HMAC filters and no raw values", async () => {
    const file = join(dir, "audit.log");
    const { client, auditor } = await harness({ auditFile: file });
    await client.callTool({ name: "sankhya_product_get", arguments: { codProd: 5 } });
    await client.callTool({ name: "sankhya_product_get", arguments: { codProd: 5 } });
    await auditor.close();

    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(first).toMatchObject({
      tool: "sankhya_product_get",
      actor: "user-1",
      outcome: "ok",
      records: 1,
      cacheHit: false,
    });
    expect(first["ts"]).toEqual(expect.any(String));
    expect(first["traceId"]).toMatch(/^[0-9a-f]{32}$/);
    expect(first["filtersHash"]).toBe(auditor.hashFilters({ codProd: 5 }));
    expect(JSON.parse(lines[1] ?? "{}")).toMatchObject({ cacheHit: true });
    // Filters are never stored in clear text.
    expect(readFileSync(file, "utf8")).not.toContain('"codProd"');
  });

  it("can answer 'who looked up X' by recomputing the HMAC of a filter", async () => {
    const file = join(dir, "audit.log");
    const { client, auditor } = await harness({ auditFile: file });
    await client.callTool({ name: "sankhya_partner_get", arguments: { document: SECRET_FILTER } });
    await auditor.close();
    const content = readFileSync(file, "utf8");
    expect(content).not.toContain(SECRET_FILTER);
    expect(content).toContain(auditor.hashFilters({ document: SECRET_FILTER }));
  });

  it("falls back to the app log when no sink is configured", () => {
    const lines: string[] = [];
    const logger = createLogger("info");
    const spy = vi.spyOn(logger, "info").mockImplementation((o: unknown) => {
      lines.push(JSON.stringify(o));
    });
    new Auditor(logger, KEY).record({
      tool: "t",
      actor: "u",
      filters: { a: 1 },
      records: 0,
      bytes: 0,
      truncated: false,
      outcome: "ok",
      latencyMs: 1,
    });
    expect(spy).toHaveBeenCalledOnce();
    expect(lines[0]).toContain("filtersHash");
    expect(lines[0]).not.toContain('"a":1');
  });
});

describe("configuration", () => {
  const base = {
    SANKHYA_BASE_URL: "https://erp.example.com",
    SANKHYA_USER: "svc",
    SANKHYA_PASSWORD: "pw",
    AYKO_API_KEY: "key",
    DATABASE_URL: "postgres://u:p@db/x",
    MCP_ENV: "prd",
    AUDIT_HMAC_KEY: "0123456789abcdef0123456789abcdef",
  };

  it("is off by default and needs no exporter settings", () => {
    const cfg = loadConfig(base);
    expect(cfg.telemetry.otlpEndpoint).toBeUndefined();
    expect(cfg.telemetry.sampleRatio).toBe(1);
    expect(cfg.telemetry.auditLogFile).toBeUndefined();
  });

  it("requires https for the collector outside dev, except on loopback", () => {
    expect(() =>
      loadConfig({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.example.com:4318" }),
    ).toThrow(/https/);
    expect(
      loadConfig({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" }).telemetry
        .otlpEndpoint,
    ).toBe("http://localhost:4318");
    expect(
      loadConfig({ ...base, OTEL_EXPORTER_OTLP_ENDPOINT: "https://otel.example.com" }).telemetry
        .otlpEndpoint,
    ).toBe("https://otel.example.com");
  });

  it("rejects an out-of-range sample ratio", () => {
    expect(() => loadConfig({ ...base, OTEL_TRACE_SAMPLE_RATIO: "2" })).toThrow();
  });
});

describe("disabled telemetry", () => {
  it("startOtel is a harmless no-op without an endpoint or exporter", async () => {
    const off = startOtel({
      endpoint: undefined,
      serviceName: "x",
      environment: "test",
      sampleRatio: 1,
      metricIntervalMs: 1000,
    });
    expect(off.enabled).toBe(false);
    await off.shutdown();
  });
});
