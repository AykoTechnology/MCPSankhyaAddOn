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

import { vi } from "vitest";
import { AdminService } from "../src/admin/service.js";
import type { App } from "../src/app.js";
import { AuthService } from "../src/auth/auth-service.js";
import { type Db, openEmbedded } from "../src/db/db.js";
import { migrate } from "../src/db/migrate.js";
import type { SankhyaClient } from "../src/sankhya/client.js";
import { Auditor } from "../src/telemetry/audit.js";
import { createLogger } from "../src/telemetry/logger.js";
import { ResultCache } from "../src/guards/cache.js";
import { UsageLimiter } from "../src/guards/limits.js";
import { adminCatalogOptions, toolCatalog } from "../src/tools/catalog.js";

/** Generous limits so unrelated tests never trip them. */
export function testGuards(overrides: Partial<ConstructorParameters<typeof UsageLimiter>[0]> = {}) {
  return {
    limits: new UsageLimiter({
      perMinute: 10_000,
      maxConcurrent: 100,
      dailyCalls: 1_000_000,
      ...overrides,
    }),
    cache: new ResultCache({ maxEntries: 100 }),
  };
}

export const PRODUCT_ROW = { CODPROD: 5, DESCRPROD: "Thing", REFERENCIA: "T-1", ATIVO: "S" };

/** A real embedded PostgreSQL + real auth/admin services, with a fake ERP client. */
export async function makeAuthApp(
  options: {
    sessionOk?: boolean;
    rows?: Record<string, unknown>[];
    disabledTools?: string[];
  } = {},
) {
  const db: Db = await openEmbedded();
  await migrate(db);
  const catalog = toolCatalog();
  // TTL 0: tests observe admin changes immediately; the cache itself has its own test.
  const auth = new AuthService(db, catalog, { tokenCacheMs: 0, policyCacheMs: 0 });
  const admin = new AdminService(db, catalog, () => auth.invalidate(), adminCatalogOptions());
  const logger = createLogger("silent");
  const get = vi.fn(() => Promise.resolve(options.rows ?? [PRODUCT_ROW]));
  const sessionOk = options.sessionOk ?? true;
  const app = {
    config: { ...testConfig(), disabledTools: options.disabledTools ?? [] },
    logger,
    db,
    auth,
    admin,
    sessions: { get: () => (sessionOk ? Promise.resolve("s") : Promise.reject(new Error("down"))) },
    deps: {
      client: { get } as unknown as SankhyaClient,
      auditor: new Auditor(logger, "0123456789abcdef0123456789abcdef"),
      ...testGuards(),
    },
  } as unknown as App;

  /** user + profile + assignment + token, in one call. */
  async function userWithToken(
    name: string,
    tools: {
      tool: string;
      fields: string[];
      maxRecords?: number;
      masks?: Record<string, "redact" | "last4">;
    }[],
  ) {
    const userId = await admin.upsertUser(
      { tenantId: "t", oid: name, upn: `${name}@x.test` },
      "test",
    );
    if (tools.length > 0) {
      await admin.saveProfile(`p-${name}`, "", tools, "test");
      await admin.assign({ type: "user", id: userId }, `p-${name}`, "test");
    }
    const created = await admin.createToken(userId, "test", 30, "test");
    return { userId, ...created };
  }
  return { app, db, auth, admin, get, userWithToken };
}
