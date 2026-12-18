import type { Logger } from "pino";
import { Agent } from "undici";
import type { Db } from "../../db/db.js";
import { GraphDirectory } from "../../entra/directory.js";
import { EntraSync } from "../../entra/sync.js";
import type { AdminService } from "../service.js";
import type { AdminUiConfig } from "./config.js";

/**
 * The directory sync of ADR-0009: it lives in the management process, so the data plane holds no
 * Graph secret and no right to write users. Several replicas may run it; a lease in the database
 * lets one sync at a time. Returns undefined when ENTRA_* is not configured.
 */
export function buildDirectorySync(
  config: AdminUiConfig,
  db: Db,
  admin: AdminService,
  logger: Logger,
): { sync: EntraSync; close(): Promise<void> } | undefined {
  const entra = config.entra;
  if (!entra) return undefined;
  const agent = new Agent({ connections: 4, connect: { timeout: 5000 } });
  const sync = new EntraSync(
    db,
    admin,
    new GraphDirectory({
      tenantId: entra.tenantId,
      clientId: entra.clientId,
      clientSecret: entra.clientSecret,
      dispatcher: agent,
    }),
    {
      tenantId: entra.tenantId,
      groupIds: entra.groupIds,
      maxDisablePercent: entra.maxDisablePercent,
    },
    logger,
  );
  return { sync, close: () => agent.close() };
}
