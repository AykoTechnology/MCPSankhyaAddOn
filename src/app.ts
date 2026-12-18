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
import { migrate, pendingMigrations } from "./db/migrate.js";
import { SankhyaClient } from "./sankhya/client.js";
import { createDispatcher } from "./sankhya/http.js";
import { SankhyaAuthenticator } from "./sankhya/login.js";
import { SessionManager } from "./sankhya/session-manager.js";
import { Auditor, fileAuditSink } from "./telemetry/audit.js";
import { registerGauges } from "./telemetry/instruments.js";
import { startOtel } from "./telemetry/otel.js";
import { createLogger } from "./telemetry/logger.js";
import { adminCatalogOptions, toolCatalog } from "./tools/catalog.js";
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
  const otel = startOtel({
    endpoint: config.telemetry.otlpEndpoint,
    serviceName: config.telemetry.serviceName,
    environment: config.env,
    sampleRatio: config.telemetry.sampleRatio,
    metricIntervalMs: config.telemetry.metricIntervalMs,
  });
  if (otel.enabled) logger.info("OpenTelemetry export enabled");

  const db = config.databaseUrl ? await openPostgres(config.databaseUrl) : await openEmbedded();
  if (config.autoMigrate) {
    await migrate(db);
  } else {
    const pending = await pendingMigrations(db);
    if (pending.length > 0) {
      await db.close();
      throw new Error(
        `Database is missing migrations (${pending.join(", ")}). Run: node dist/cli/admin.js migrate (migration role), or set MCP_AUTO_MIGRATE=true.`,
      );
    }
  }
  if (config.env === "dev" && config.devToken) {
    await seedDev(db, config.devToken);
    logger.warn("dev bootstrap token enabled (MCP_ENV=dev only)");
  }

  const catalog = toolCatalog();
  const unknown = config.disabledTools.filter((t) => !catalog.has(t));
  if (unknown.length > 0) {
    throw new Error(`MCP_DISABLED_TOOLS names unknown tools: ${unknown.join(", ")}.`);
  }
  const auth = new AuthService(db, catalog);
  const admin = new AdminService(db, catalog, () => auth.invalidate(), adminCatalogOptions());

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
    new SankhyaAuthenticator(config, dispatcher, logger),
    config.sankhya.sessionMaxAgeMs,
    Date.now,
    config.sankhya.loginCooldownMs,
  );
  const client = new SankhyaClient(config, sessions, dispatcher);
  const auditor = new Auditor(
    logger,
    config.secrets.auditHmacKey,
    config.telemetry.auditLogFile ? fileAuditSink(config.telemetry.auditLogFile) : undefined,
  );
  const cache = new ResultCache({ maxEntries: config.limits.cacheMaxEntries });
  registerGauges({ circuitState: () => client.circuitState, cacheEntries: () => cache.size });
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
      cache,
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
      await auditor.close();
      await otel.shutdown();
    },
  };
}
