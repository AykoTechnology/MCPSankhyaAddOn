import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/env.js";
import { testConfig } from "../helpers.js";

describe("config", () => {
  it("accepts https", () => {
    expect(testConfig().sankhya.baseUrl.protocol).toBe("https:");
  });

  it("rejects http unless dev with the explicit flag", () => {
    expect(() => testConfig({ SANKHYA_BASE_URL: "http://erp.test" })).toThrow(/https/);
    expect(() =>
      testConfig({
        SANKHYA_BASE_URL: "http://erp.test",
        SANKHYA_ALLOW_INSECURE_HTTP: "true",
        MCP_ENV: "uat",
      }),
    ).toThrow(/https/);
    expect(
      testConfig({ SANKHYA_BASE_URL: "http://erp.test", SANKHYA_ALLOW_INSECURE_HTTP: "true" })
        .sankhya.baseUrl.protocol,
    ).toBe("http:");
  });

  it("never echoes secret values in validation errors", () => {
    try {
      testConfig({ AUDIT_HMAC_KEY: "short-secret" });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain("short-secret");
    }
  });
});

describe("phase 1 configuration", () => {
  const TOKEN = `mcp_${"a".repeat(43)}`;

  it("accepts the dev token only with MCP_ENV=dev", () => {
    expect(testConfig({ MCP_DEV_TOKEN: TOKEN }).devToken).toBe(TOKEN);
    expect(() =>
      testConfig({ MCP_ENV: "uat", DATABASE_URL: "postgres://x/y", MCP_DEV_TOKEN: TOKEN }),
    ).toThrow(/only accepted with MCP_ENV=dev/);
  });

  it("requires DATABASE_URL outside dev and a well-formed dev token", () => {
    expect(() => testConfig({ MCP_ENV: "prd" })).toThrow(/DATABASE_URL/);
    expect(() => testConfig({ MCP_DEV_TOKEN: "weak" })).toThrow(/must look like a token/);
  });

  it("requires a stable audit key outside dev", () => {
    const base = {
      MCP_ENV: "prd",
      SANKHYA_BASE_URL: "https://erp.test",
      SANKHYA_USER: "svc",
      SANKHYA_PASSWORD: "pw",
      AYKO_API_KEY: "key",
      DATABASE_URL: "postgres://u:p@db/x",
    };
    expect(() => loadConfig(base)).toThrow(/AUDIT_HMAC_KEY/);
    expect(loadConfig({ ...base, AUDIT_HMAC_KEY: "0123456789abcdef0123456789abcdef" }).env).toBe(
      "prd",
    );
  });
});

describe("production template (config/.env.production.example)", () => {
  const file = readFileSync("config/.env.production.example", "utf8");
  const assigned = new Map<string, string>();
  for (const line of file.split("\n")) {
    const m = /^([A-Z][A-Z0-9_]*)=([^#]*)/.exec(line);
    if (m?.[1]) assigned.set(m[1], (m[2] ?? "").trim());
  }
  const FILLED = {
    DATABASE_URL: "postgres://u:p@db.example.com:5432/mcp?sslmode=require",
    SANKHYA_USER: "svc_read",
    SANKHYA_PASSWORD: "placeholder-password",
    AYKO_API_KEY: "placeholder-api-key",
    AUDIT_HMAC_KEY: "0123456789abcdef0123456789abcdef",
  };

  it("documents every variable the configuration reads, except the dev-only ones", () => {
    const source = readFileSync("src/config/env.ts", "utf8");
    const known = [...source.matchAll(/^\s{2}([A-Z][A-Z0-9_]+):\s*z\./gm)].map((m) => m[1] ?? "");
    const devOnly = new Set(["MCP_DEV_TOKEN", "SANKHYA_ALLOW_INSECURE_HTTP"]);
    // Optional and left unset on purpose: a path assigned here would stop the process where the file is absent.
    // They must still be written down in the template, as a comment.
    const commentedOnly = new Set(["SANKHYA_CA_FILE"]);
    const template = readFileSync("config/.env.production.example", "utf8");
    const missing = known.filter(
      (k) =>
        !devOnly.has(k) &&
        (commentedOnly.has(k) ? !new RegExp(`^# ${k}=`, "m").test(template) : !assigned.has(k)),
    );
    expect(missing).toEqual([]);
  });

  it("boots once the placeholders are filled in, with production safeguards on", () => {
    const cfg = loadConfig({ ...Object.fromEntries(assigned), ...FILLED });
    expect(cfg.env).toBe("prd");
    expect(cfg.sankhya.baseUrl.protocol).toBe("https:");
    expect(cfg.autoMigrate).toBe(false);
    expect(cfg.telemetry.otlpEndpoint).toMatch(/^https:/);
    expect(cfg.telemetry.auditLogFile).toBeDefined();
    expect(cfg.disabledTools).toEqual([]);
  });

  it("contains no real-looking secret and never enables the dev-only switches", () => {
    for (const secret of [
      "DATABASE_URL",
      "SANKHYA_USER",
      "SANKHYA_PASSWORD",
      "AYKO_API_KEY",
      "AUDIT_HMAC_KEY",
      "OTEL_EXPORTER_OTLP_HEADERS",
    ]) {
      expect(assigned.get(secret), secret).toBe("");
    }
    expect(file).not.toMatch(/^MCP_DEV_TOKEN=|^SANKHYA_ALLOW_INSECURE_HTTP=/m);
  });
});
