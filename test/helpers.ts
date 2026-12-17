import { loadConfig, type AppConfig } from "../src/config/env.js";

export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig({
    MCP_ENV: "dev",
    SANKHYA_BASE_URL: "https://erp.test",
    SANKHYA_USER: "MCP_READ",
    SANKHYA_PASSWORD: "super-secret-password",
    AYKO_API_KEY: "test-api-key-123",
    AUDIT_HMAC_KEY: "0123456789abcdef0123456789abcdef",
    SANKHYA_TIMEOUT_MS: "1000",
    ...overrides,
  });
}
