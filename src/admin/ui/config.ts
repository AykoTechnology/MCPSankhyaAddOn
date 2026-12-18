import { z } from "zod";
import { type EntraConfig, buildEntra, entraShape } from "../../entra/config.js";

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const list = (value: string): string[] =>
  value
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);

const schema = z.object({
  MCP_ENV: z.enum(["dev", "uat", "prd"]).default("dev"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
  DATABASE_URL: z.string().min(1),
  ADMIN_HOST: z.string().default("127.0.0.1"),
  ADMIN_PORT: z.coerce.number().int().min(1).max(65535).default(8081),
  /** Extra Host header values accepted behind a gateway (the public URL's host is always accepted). */
  ADMIN_ALLOWED_HOSTS: z.string().default(""),
  /** External base URL of this UI, no path (e.g. https://mcp-admin.example.com). */
  ADMIN_PUBLIC_URL: z.url(),
  /** OIDC issuer, e.g. https://login.microsoftonline.com/<tenant>/v2.0 */
  ADMIN_OIDC_ISSUER: z.url(),
  ADMIN_OIDC_CLIENT_ID: z.string().min(1),
  ADMIN_OIDC_CLIENT_SECRET: z.string().min(8),
  /** When set, the id_token's `tid` must match (Entra tenant pinning). */
  ADMIN_OIDC_TENANT_ID: z.string().regex(GUID_RE, "must be a GUID").optional(),
  /** Who may use the UI: Entra object ids and/or group ids (at least one of the two lists). */
  ADMIN_OIDS: z.string().default(""),
  ADMIN_GROUP_IDS: z.string().default(""),
  ADMIN_SESSION_IDLE_MIN: z.coerce.number().int().min(1).max(240).default(30),
  ADMIN_SESSION_MAX_HOURS: z.coerce.number().int().min(1).max(24).default(8),
  ADMIN_FONTS_DIR: z.string().min(1).optional(),
  ...entraShape,
});

export interface AdminUiConfig {
  env: "dev" | "uat" | "prd";
  logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace";
  databaseUrl: string;
  host: string;
  port: number;
  allowedHosts: string[];
  publicUrl: URL;
  /** Secure cookies (https public URL). Production always is. */
  secureCookies: boolean;
  oidc: {
    issuer: string;
    clientId: string;
    clientSecret: string;
    tenantId: string | undefined;
    redirectUri: string;
  };
  admins: { oids: string[]; groupIds: string[] };
  session: { idleMs: number; maxMs: number };
  /** Optional folder with the licensed AYKO webfonts (never committed); absent = Satoshi/Arial fallback. */
  fontsDir: string | undefined;
  /** Directory sync (ADR-0009: it runs here, not in /mcp). Absent = no sync. */
  entra: EntraConfig | undefined;
}

export function loadAdminUiConfig(source: NodeJS.ProcessEnv = process.env): AdminUiConfig {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    // Names and reasons only: never echo values (they may be secrets).
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid admin UI configuration: ${issues.join("; ")}`);
  }
  const e = parsed.data;
  const publicUrl = new URL(e.ADMIN_PUBLIC_URL);
  if (publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash) {
    throw new Error("ADMIN_PUBLIC_URL must be a bare origin (no path, query or fragment).");
  }
  const issuer = new URL(e.ADMIN_OIDC_ISSUER);
  const loopback = (u: URL): boolean => LOOPBACK.has(u.hostname);

  // Outside dev, credentials and tokens only travel over https.
  if (e.MCP_ENV !== "dev") {
    if (publicUrl.protocol !== "https:") throw new Error("ADMIN_PUBLIC_URL must use https.");
    if (issuer.protocol !== "https:") throw new Error("ADMIN_OIDC_ISSUER must use https.");
  } else {
    if (publicUrl.protocol !== "https:" && !loopback(publicUrl)) {
      throw new Error("In dev, plain http is only accepted for a loopback ADMIN_PUBLIC_URL.");
    }
    if (issuer.protocol !== "https:" && !loopback(issuer)) {
      throw new Error("In dev, plain http is only accepted for a loopback ADMIN_OIDC_ISSUER.");
    }
  }

  const oids = list(e.ADMIN_OIDS);
  const groupIds = list(e.ADMIN_GROUP_IDS);
  if (oids.length === 0 && groupIds.length === 0) {
    throw new Error("Set ADMIN_OIDS and/or ADMIN_GROUP_IDS: nobody could sign in otherwise.");
  }
  for (const id of [...oids, ...groupIds]) {
    if (!GUID_RE.test(id)) throw new Error("ADMIN_OIDS / ADMIN_GROUP_IDS must hold GUIDs.");
  }

  return {
    env: e.MCP_ENV,
    logLevel: e.LOG_LEVEL,
    fontsDir: e.ADMIN_FONTS_DIR,
    entra: buildEntra(e),
    databaseUrl: e.DATABASE_URL,
    host: e.ADMIN_HOST,
    port: e.ADMIN_PORT,
    allowedHosts: [...new Set([...list(e.ADMIN_ALLOWED_HOSTS), publicUrl.host.toLowerCase()])],
    publicUrl,
    secureCookies: publicUrl.protocol === "https:",
    oidc: {
      issuer: e.ADMIN_OIDC_ISSUER.replace(/\/+$/, ""),
      clientId: e.ADMIN_OIDC_CLIENT_ID,
      clientSecret: e.ADMIN_OIDC_CLIENT_SECRET,
      tenantId: e.ADMIN_OIDC_TENANT_ID?.toLowerCase(),
      redirectUri: new URL("/auth/callback", publicUrl).toString(),
    },
    admins: { oids, groupIds },
    session: {
      idleMs: e.ADMIN_SESSION_IDLE_MIN * 60_000,
      maxMs: e.ADMIN_SESSION_MAX_HOURS * 3_600_000,
    },
  };
}
