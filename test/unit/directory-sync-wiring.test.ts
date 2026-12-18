import { describe, expect, it } from "vitest";
import pino from "pino";
import { AdminService } from "../../src/admin/service.js";
import { loadAdminUiConfig } from "../../src/admin/ui/config.js";
import { buildDirectorySync } from "../../src/admin/ui/sync.js";
import { openEmbedded } from "../../src/db/db.js";
import { migrate } from "../../src/db/migrate.js";
import { adminCatalogOptions, toolCatalog } from "../../src/tools/catalog.js";

const GUID = "11111111-1111-1111-1111-111111111111";
const base = {
  MCP_ENV: "dev",
  DATABASE_URL: "postgres://unused",
  ADMIN_PUBLIC_URL: "http://127.0.0.1:8081",
  ADMIN_OIDC_ISSUER: "http://127.0.0.1:9099",
  ADMIN_OIDC_CLIENT_ID: "c",
  ADMIN_OIDC_CLIENT_SECRET: "placeholder-secret",
  ADMIN_OIDS: GUID,
};

async function parts() {
  const db = await openEmbedded();
  await migrate(db);
  const admin = new AdminService(db, toolCatalog(), undefined, adminCatalogOptions());
  return { db, admin, logger: pino({ level: "silent" }) };
}

describe("directory sync wiring in the UI process", () => {
  it("does nothing without ENTRA_*", async () => {
    const { db, admin, logger } = await parts();
    try {
      expect(buildDirectorySync(loadAdminUiConfig(base), db, admin, logger)).toBeUndefined();
    } finally {
      await db.close();
    }
  });

  it("builds a sync, with a closable HTTP agent, when ENTRA_* is configured", async () => {
    const { db, admin, logger } = await parts();
    try {
      const config = loadAdminUiConfig({
        ...base,
        ENTRA_TENANT_ID: GUID,
        ENTRA_CLIENT_ID: GUID,
        ENTRA_CLIENT_SECRET: "placeholder-secret",
        ENTRA_GROUP_IDS: GUID,
      });
      const built = buildDirectorySync(config, db, admin, logger);
      expect(built?.sync).toBeDefined();
      await built?.close();
    } finally {
      await db.close();
    }
  });
});
