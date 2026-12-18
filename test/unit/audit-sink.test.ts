import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUDIT_STDOUT, Auditor, auditSinkFor } from "../../src/telemetry/audit.js";
import { createLogger } from "../../src/telemetry/logger.js";

const KEY = "k".repeat(40);
const event = {
  tool: "sankhya_partner_get",
  actor: "user-1",
  filters: { document: "12345678901" },
  records: 1,
  bytes: 120,
  truncated: false,
  outcome: "ok" as const,
  latencyMs: 12,
};

afterEach(() => vi.restoreAllMocks());

describe("audit destination", () => {
  it("writes one tagged JSON line per call to stdout, apart from the application log", async () => {
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
      out.push(String(c));
      return true;
    });
    const sink = auditSinkFor(AUDIT_STDOUT);
    const auditor = new Auditor(createLogger("silent"), KEY, sink);
    auditor.record(event);
    auditor.record({ ...event, outcome: "error", errorCode: "RATE_LIMITED" });
    await auditor.close();
    expect(out).toHaveLength(2);
    const lines = out.map((l) => JSON.parse(l) as Record<string, unknown>);
    for (const l of lines) {
      expect(l["stream"]).toBe("audit");
      expect(l["actor"]).toBe("user-1");
      expect(l["filtersHash"]).toMatch(/^[0-9a-f]{32}$/);
      expect(l["level"]).toBeUndefined(); // not an application log record
    }
    expect(lines[1]?.["errorCode"]).toBe("RATE_LIMITED");
  });

  it("never writes the filter values themselves, only their keyed hash", () => {
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((c: string | Uint8Array) => {
      out.push(String(c));
      return true;
    });
    new Auditor(createLogger("silent"), KEY, auditSinkFor("stdout")).record(event);
    expect(out.join("")).not.toContain("12345678901");
    expect(out.join("")).not.toContain(KEY);
  });

  it("keeps the file destination, append-only and private, with the same tag", async () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-"));
    try {
      const path = join(dir, "audit.jsonl");
      const a = new Auditor(createLogger("silent"), KEY, auditSinkFor(path));
      a.record(event);
      await a.close();
      const b = new Auditor(createLogger("silent"), KEY, auditSinkFor(path));
      b.record(event);
      await b.close();
      const lines = readFileSync(path, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect((JSON.parse(lines[0] ?? "{}") as Record<string, unknown>)["stream"]).toBe("audit");
      expect(statSync(path).mode & 0o077).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("has no sink when nothing is configured", () => {
    expect(auditSinkFor(undefined)).toBeUndefined();
    expect(auditSinkFor("")).toBeUndefined();
  });

  it("hashes the filters with a key: same input and key give the same hash, anything else does not", () => {
    const a = new Auditor(createLogger("silent"), KEY);
    const same = new Auditor(createLogger("silent"), KEY);
    const otherKey = new Auditor(createLogger("silent"), "z".repeat(40));
    const f = { document: "12345678901" };
    expect(a.hashFilters(f)).toBe(same.hashFilters(f)); // stable across restarts
    expect(a.hashFilters(f)).not.toBe(a.hashFilters({ document: "10987654321" }));
    expect(a.hashFilters(f)).not.toBe(otherKey.hashFilters(f));
    expect(a.hashFilters(f)).not.toContain("12345678901");
  });
});
