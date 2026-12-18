import { z } from "zod";

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Entra ID sync settings (all four of tenant/client/secret/groups, or none). The sync runs in the
 * management UI process (ADR-0009), never in the data plane. The secret comes from the `admin-secrets` Kubernetes Secret.
 */
export const entraShape = {
  ENTRA_TENANT_ID: z.string().regex(GUID_RE, "must be a GUID").optional(),
  ENTRA_CLIENT_ID: z.string().regex(GUID_RE, "must be a GUID").optional(),
  ENTRA_CLIENT_SECRET: z.string().min(8).optional(),
  ENTRA_GROUP_IDS: z.string().optional(),
  ENTRA_SYNC_INTERVAL_MIN: z.coerce.number().int().min(1).max(1440).default(5),
  ENTRA_MAX_DISABLE_PERCENT: z.coerce.number().int().min(1).max(100).default(50),
};

export interface EntraConfig {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  groupIds: string[];
  intervalMs: number;
  maxDisablePercent: number;
}

export type EntraEnv = z.infer<z.ZodObject<typeof entraShape>>;

export function buildEntra(e: EntraEnv): EntraConfig | undefined {
  const parts = [e.ENTRA_TENANT_ID, e.ENTRA_CLIENT_ID, e.ENTRA_CLIENT_SECRET, e.ENTRA_GROUP_IDS];
  const set = parts.filter((v) => v !== undefined && v !== "").length;
  if (set === 0) return undefined;
  if (set !== 4) {
    throw new Error(
      "Entra sync needs ENTRA_TENANT_ID, ENTRA_CLIENT_ID, ENTRA_CLIENT_SECRET and ENTRA_GROUP_IDS together.",
    );
  }
  const groupIds = (e.ENTRA_GROUP_IDS ?? "")
    .split(",")
    .map((g) => g.trim().toLowerCase())
    .filter(Boolean);
  if (groupIds.length === 0 || !groupIds.every((g) => GUID_RE.test(g))) {
    throw new Error("ENTRA_GROUP_IDS must be a comma-separated list of group GUIDs.");
  }
  return {
    tenantId: (e.ENTRA_TENANT_ID as string).toLowerCase(),
    clientId: e.ENTRA_CLIENT_ID as string,
    clientSecret: e.ENTRA_CLIENT_SECRET as string,
    groupIds,
    intervalMs: e.ENTRA_SYNC_INTERVAL_MIN * 60_000,
    maxDisablePercent: e.ENTRA_MAX_DISABLE_PERCENT,
  };
}

/** Entra settings alone (the admin CLI and the UI need no Sankhya configuration). */
export function loadEntraConfig(source: NodeJS.ProcessEnv = process.env): EntraConfig | undefined {
  const parsed = z.object(entraShape).safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration: ${issues.join("; ")}`);
  }
  return buildEntra(parsed.data);
}
