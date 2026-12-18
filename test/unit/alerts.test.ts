/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unsafe-call --
   parsed YAML is untyped by nature; the assertions below are what pins its shape. */
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const doc: Doc = parse(readFileSync("deploy/observability/alerts.yaml", "utf8"));
const rules: Doc[] = doc["groups"].flatMap((g: Doc) => g["rules"] as Doc[]);
const source = readFileSync("src/telemetry/instruments.ts", "utf8");

// OpenTelemetry -> Prometheus name translation (default OTLP ingestion).
const UNIT: Record<string, string> = { ms: "_milliseconds", By: "_bytes" };
function promName(otel: string, kind: "counter" | "histogram" | "gauge", unit?: string): string {
  const base = otel.replaceAll(".", "_") + (unit ? (UNIT[unit] ?? "") : "");
  return kind === "counter" ? `${base}_total` : base;
}

/** Every instrument created in the code, with the Prometheus name it ends up with. */
function emitted(): Set<string> {
  const out = new Set<string>();
  const re = /create(Counter|Histogram|ObservableGauge)\(\s*"([^"]+)"\s*,\s*\{([^}]*)\}/g;
  for (const m of source.matchAll(re)) {
    const unit = /unit:\s*"([^"]+)"/.exec(m[3] ?? "")?.[1];
    const kind = m[1] === "Counter" ? "counter" : m[1] === "Histogram" ? "histogram" : "gauge";
    const name = promName(m[2]!, kind, unit);
    out.add(name);
    if (kind === "histogram") for (const s of ["_bucket", "_sum", "_count"]) out.add(name + s);
  }
  return out;
}
const LABELS = new Set(
  [...source.matchAll(/"((?:mcp|sankhya)\.[a-z_.]+)":/g)].map((m) => m[1]!.replaceAll(".", "_")),
);
// kube-state-metrics series the platform alerts rely on.
const KUBE = new Set(["kube_deployment_status_replicas_available"]);

function metricsIn(expr: string): string[] {
  // Drop label matchers and string literals, then read the identifiers that name a series.
  const bare = expr.replace(/\{[^}]*\}/g, "").replace(/"[^"]*"/g, '""');
  return [...bare.matchAll(/\b((?:mcp|sankhya|kube)_[a-z0-9_]+)\b/g)].map((m) => m[1]!);
}

describe("alert rules", () => {
  it("parses, and every rule has a name, an expression, a severity and a runbook that exists", () => {
    expect(rules.length).toBeGreaterThanOrEqual(8);
    const names = new Set<string>();
    for (const r of rules) {
      expect(names.has(r["alert"]), `duplicate ${r["alert"]}`).toBe(false);
      names.add(r["alert"]);
      expect(typeof r["expr"]).toBe("string");
      expect(["page", "ticket"]).toContain(r["labels"].severity);
      expect(r["annotations"].summary.length).toBeGreaterThan(10);
      expect(r["annotations"].description.length).toBeGreaterThan(10);
      expect(
        existsSync(r["annotations"].runbook),
        `${r["alert"]} -> ${r["annotations"].runbook}`,
      ).toBe(true);
      expect(r["for"], r["alert"]).toBeDefined();
    }
  });

  it("only uses metrics the code emits (or the kube-state series it declares)", () => {
    const known = new Set([...emitted(), ...KUBE]);
    expect(known.size).toBeGreaterThan(8);
    for (const r of rules) {
      const used = metricsIn(r["expr"]);
      expect(used.length, r["alert"]).toBeGreaterThan(0);
      for (const m of used) expect(known.has(m), `${r["alert"]} uses ${m}`).toBe(true);
    }
  });

  it("only filters by labels the code attaches, and by error codes that exist", () => {
    const codes = new Set(
      [...readFileSync("src/sankhya/errors.ts", "utf8").matchAll(/"([A-Z_]{4,})"/g)].map(
        (m) => m[1],
      ),
    );
    for (const r of rules) {
      for (const m of (r["expr"] as string).matchAll(/([a-z_]+)\s*=~?\s*"([^"]*)"/g)) {
        const [, label, value] = m;
        if (["namespace", "deployment"].includes(label!)) continue;
        expect(LABELS.has(label!), `${r["alert"]} label ${label}`).toBe(true);
        if (label === "mcp_error_code")
          expect(codes.has(value), `${r["alert"]} code ${value}`).toBe(true);
      }
    }
  });

  it("never groups or labels by a user identity, token or filter", () => {
    for (const r of rules)
      expect(r["expr"], r["alert"]).not.toMatch(/\bby\s*\([^)]*(actor|user|token|filter)/i);
    for (const l of LABELS) expect(l).not.toMatch(/actor|user|filter|token/);
  });

  it("covers the situations the runbooks describe", () => {
    const names = rules.map((r) => r["alert"]);
    for (const n of [
      "SankhyaCircuitOpen",
      "SankhyaSlow",
      "SankhyaRejectedBurst",
      "AuthFailureSpike",
      "McpNoReplicasAvailable",
      "McpTelemetryMissing",
    ]) {
      expect(names).toContain(n);
    }
    const circuit = rules.find((r) => r["alert"] === "SankhyaCircuitOpen")!;
    expect(circuit["expr"]).toContain(">= 2"); // 2 = open in registerGauges
    expect(source).toContain("0 closed, 1 half-open, 2 open");
  });
});
