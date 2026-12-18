import { adminCatalogOptions, toolCatalog } from "../../tools/catalog.js";
import { openPostgres } from "../../db/db.js";
import { MIGRATIONS } from "../../db/migrate.js";
import { createLogger } from "../../telemetry/logger.js";
import { AdminService } from "../service.js";
import { type AdminUiConfig, loadAdminUiConfig } from "./config.js";
import { OidcClient } from "./oidc.js";
import { createAdminUiServer } from "./server.js";
import { AdminSessions } from "./sessions.js";
import { buildDirectorySync } from "./sync.js";

/**
 * Management UI process (ADR-0008): separate from /mcp, no Sankhya credentials, only the database
 * and the identity provider. It does not run migrations (the data plane and the CLI do); it checks
 * they were applied so a half-migrated database fails at boot instead of at the first click.
 */
export async function startAdminUi(config: AdminUiConfig = loadAdminUiConfig()) {
  const logger = createLogger(config.logLevel);
  const db = await openPostgres(config.databaseUrl);
  const applied = new Set(
    (await db.query<{ id: string }>("select id from schema_migrations")).map((r) => r.id),
  );
  const missing = MIGRATIONS.filter((m) => !applied.has(m.id)).map((m) => m.id);
  if (missing.length > 0) {
    await db.close();
    throw new Error(
      `Database is missing migrations (${missing.join(", ")}). Run: node dist/cli/admin.js migrate`,
    );
  }
  const admin = new AdminService(db, toolCatalog(), undefined, adminCatalogOptions());
  const directory = buildDirectorySync(config, db, admin, logger);
  const server = createAdminUiServer({
    config,
    admin,
    oidc: new OidcClient(config.oidc),
    sessions: new AdminSessions(db, config.session),
    logger,
  });
  await new Promise<void>((resolve) => server.listen(config.port, config.host, resolve));
  logger.info({ host: config.host, port: config.port }, "admin UI ready");
  if (directory && config.entra) {
    directory.sync.start(config.entra.intervalMs);
    logger.info({ everyMs: config.entra.intervalMs }, "directory sync enabled");
  }
  const stop = (): void => {
    directory?.sync.stop();
    server.close(
      () =>
        void (directory?.close() ?? Promise.resolve())
          .then(() => db.close())
          .finally(() => process.exit(0)),
    );
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return { server, db, sync: directory?.sync };
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("main.ts")) {
  await startAdminUi();
}
