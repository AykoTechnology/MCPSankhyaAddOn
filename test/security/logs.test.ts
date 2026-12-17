import { Writable } from "node:stream";
import { pino } from "pino";
import { describe, expect, it } from "vitest";
import { Auditor } from "../../src/telemetry/audit.js";
import { REDACT_PATHS, createLogger } from "../../src/telemetry/logger.js";

describe("logs (security #7)", () => {
  it("redacts secrets and PII fields", () => {
    expect(typeof createLogger("silent").info).toBe("function");
    let out = "";
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        out += chunk.toString();
        cb();
      },
    });
    // Uses the production redact paths, captured in memory.
    const logger = pino(
      {
        redact: {
          paths: REDACT_PATHS,
          censor: "[redacted]",
        },
      },
      sink,
    );
    logger.info({
      headers: { authorization: "Bearer abc", "x-api-key": "k" },
      password: "p",
      mgeSession: "S",
      user: { email: "a@b.c", cpf: "123" },
    });
    expect(out).not.toMatch(/Bearer abc|kkkk-key|pppp-pass|SSSS-sess|a@b\.c|123\.456/);
  });

  it("audit events carry an HMAC of the filters, never the filters", () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _e, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const auditor = new Auditor(pino(sink), "0123456789abcdef0123456789abcdef");
    auditor.record({
      tool: "sankhya_partner_get",
      actor: "u1",
      filters: { document: "12345678000190" },
      records: 1,
      bytes: 10,
      truncated: false,
      outcome: "ok",
      latencyMs: 5,
    });
    const line = lines.join("");
    expect(line).not.toContain("12345678000190");
    expect(line).toMatch(/"filtersHash":"[0-9a-f]{32}"/);
    expect(auditor.hashFilters({ document: "12345678000190" })).toBe(
      auditor.hashFilters({ document: "12345678000190" }),
    );
  });
});
