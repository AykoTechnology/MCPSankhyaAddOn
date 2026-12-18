import type { Logger } from "pino";
import { Agent } from "undici";
import { seedDev } from "./admin/dev-seed.js";
import { AdminService } from "./admin/service.js";
import { GraphDirectory } from "./entra/directory.js";
import { EntraSync } from "./entra/sync.js";
import { AuthService } from "./auth/auth-service.js";
import { type AppConfig, loadConfig } from "./config/env.js";
import { ResultCache } from "./guards/cache.js";
import { UsageLimiter } from "./guards/limits.js";
import { type Db, openEmbedded, openPostgres } from "./db/db.js";
import { migrate } from "./db/migrate.js";
import { SankhyaClient } from "./sankhya/client.js";
import { createDispatcher } from "./sankhya/http.js";
import { SankhyaAuthenticator } from "./sankhya/login.js";
import { SessionManager } from "./sankhya/session-manager.js";
import { Auditor } from "./telemetry/audit.js";
import { createLogger } from "./telemetry/logger.js";
import { toolCatalog } from "./tools/catalog.js";
import type { ToolDeps } from "./tools/framework.js";

export interface App {
  config: AppConfig;
  logger: Logger;
  /** Shared dependencies; the per-request `actor` is added by the transport. */
  deps: Omit<ToolDeps, "actor">;
  db: Db;
  auth: AuthService;
  admin: AdminService;
  /** Present only when ENTRA_* is configured. */
  entra: EntraSync | undefined;
  sessions: SessionManager;
  shutdown(): Promise<void>;
}

export async function createApp(config: AppConfig = loadConfig()): Promise<App> {
  const logger = createLogger(config.logLevel);

  const db = config.databaseUrl ? await openPostgres(config.databaseUrl) : await openEmbedded();
  await migrate(db);
  if (config.env === "dev" && config.devToken) {
    await seedDev(db, config.devToken);
    logger.warn("dev bootstrap token enabled (MCP_ENV=dev only)");
  }

  const catalog = toolCatalog();
  const auth = new AuthService(db, catalog);
  const admin = new AdminService(db, catalog, () => auth.invalidate());

  const entraAgent = config.entra
    ? new Agent({ connections: 4, connect: { timeout: 5000 } })
    : undefined;
  const entra =
    config.entra && entraAgent
      ? new EntraSync(
          db,
          admin,
          new GraphDirectory({
            tenantId: config.entra.tenantId,
            clientId: config.entra.clientId,
            clientSecret: config.entra.clientSecret,
            dispatcher: entraAgent,
          }),
          {
            tenantId: config.entra.tenantId,
            groupIds: config.entra.groupIds,
            maxDisablePercent: config.entra.maxDisablePercent,
          },
          logger,
        )
      : undefined;

  const dispatcher = createDispatcher(config);
  const sessions = new SessionManager(
    new SankhyaAuthenticator(config, dispatcher),
    config.sankhya.sessionMaxAgeMs,
  );
  const client = new SankhyaClient(config, sessions, dispatcher);
  const auditor = new Auditor(logger, config.secrets.auditHmacKey);
  return {
    config,
    logger,
    deps: {
      client,
      auditor,
      limits: new UsageLimiter({
        perMinute: config.limits.perMinute,
        maxConcurrent: config.limits.maxConcurrent,
        dailyCalls: config.limits.dailyCalls,
      }),
      cache: new ResultCache({ maxEntries: config.limits.cacheMaxEntries }),
    },
    db,
    auth,
    admin,
    entra,
    sessions,
    async shutdown() {
      entra?.stop();
      await entraAgent?.close();
      await sessions.close();
      await dispatcher.close();
      await db.close();
    },
  };
}
