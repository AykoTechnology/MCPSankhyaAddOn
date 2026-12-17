import { describe, expect, it } from "vitest";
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
});
