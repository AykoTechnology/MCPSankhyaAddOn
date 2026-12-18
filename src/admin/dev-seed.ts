import { hashToken, tokenPrefix } from "../auth/tokens.js";
import type { Db } from "../db/db.js";
import { TOOLS } from "../tools/catalog.js";
import { AdminService } from "./service.js";

export const DEV_UPN = "dev@local.invalid";

/** Dev only: a local user holding every tool, reachable with the token from MCP_DEV_TOKEN. */
export async function seedDev(db: Db, token: string): Promise<void> {
  const admin = new AdminService(db, new Map(TOOLS.map((t) => [t.name, t.columns])));
  const userId = await admin.upsertUser(
    { tenantId: "dev", oid: "dev-user", upn: DEV_UPN },
    "dev-seed",
  );
  await admin.saveProfile(
    "dev-all",
    "Local development: every tool, every field.",
    TOOLS.map((t) => ({ tool: t.name, fields: [...t.columns] })),
    "dev-seed",
  );
  await admin.assign({ type: "user", id: userId }, "dev-all", "dev-seed");
  await db.query(
    `insert into tokens (user_id, label, prefix, token_hash, expires_at, created_by)
     values ($1::uuid, 'dev bootstrap', $2, $3, now() + interval '1 day', 'dev-seed')
     on conflict (token_hash) do nothing`,
    [userId, tokenPrefix(token), hashToken(token)],
  );
}
