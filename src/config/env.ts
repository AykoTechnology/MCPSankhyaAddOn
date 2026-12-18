import { z } from "zod";

const bool = z
  .enum(["true", "false"])
  .default("false")
  .transform((v) => v === "true");

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Entra ID sync (all four of tenant/client/secret/groups, or none). The secret moves to Key Vault.
const entraShape = {
  ENTRA_TENANT_ID: z.string().regex(GUID_RE, "must be a GUID").optional(),
  ENTRA_CLIENT_ID: z.string().regex(GUID_RE, "must be a GUID").optional(),
  ENTRA_CLIENT_SECRET: z.string().min(8).optional(),
  ENTRA_GROUP_IDS: z.string().optional(),
  ENTRA_SYNC_INTERVAL_MIN: z.coerce.number().int().min(1).max(1440).default(5),
  ENTRA_MAX_DISABLE_PERCENT: z.coerce.number().int().min(1).max(100).default(50),
};

const schema = z.object({
  MCP_ENV: z.enum(["dev", "uat", "prd"]).default("dev"),
  MCP_HOST: z.string().default("127.0.0.1"),
  // Hosts the gateway/clients may use in the Host header (DNS-rebinding defence). Loopback always ok.
  MCP_ALLOWED_HOSTS: z.string().default(""),
  // PostgreSQL holding users, profiles and tokens. Without it only MCP_ENV=dev runs (embedded DB).
  DATABASE_URL: z.string().min(1).optional(),
  // Dev only: seeds a user with every tool and this token, so local clients/tests can authenticate.
  MCP_DEV_TOKEN: z.string().optional(),
  // Apply pending migrations at boot. Default: yes in dev (embedded DB), no in uat/prd, where a
  // separate migration step with its own DDL role runs `node dist/cli/admin.js migrate` and the
  // data plane only checks that it was done.
  MCP_AUTO_MIGRATE: z.enum(["true", "false"]).optional(),
  MCP_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

  SANKHYA_BASE_URL: z.url(),
  SANKHYA_ALLOW_INSECURE_HTTP: bool,
  SANKHYA_LOGIN_PATH: z.string().startsWith("/").default("/mge/service.sbr"),
  SANKHYA_ADDON_PATH: z.string().startsWith("/").default("/aykoconnect/service.sbr"),
  SANKHYA_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(2000),
  SANKHYA_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
  ...entraShape,
  // Usage protections (per user, in memory).
  MCP_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(60),
  MCP_MAX_CONCURRENT_PER_USER: z.coerce.number().int().positive().default(4),
  MCP_DAILY_CALL_LIMIT: z.coerce.number().int().positive().default(5000),
  MCP_CACHE_MAX_ENTRIES: z.coerce.number().int().min(0).default(1000),
  SANKHYA_BREAKER_FAILURES: z.coerce.number().int().positive().default(5),
  SANKHYA_BREAKER_RESET_MS: z.coerce.number().int().positive().default(30_000),
  SANKHYA_MAX_CONCURRENCY: z.coerce.number().int().positive().default(8),
  /** After the ERP refuses the technical login, wait this long before trying again (0 = off). */
  SANKHYA_LOGIN_COOLDOWN_MS: z.coerce.number().int().min(0).default(60_000),
  SANKHYA_SESSION_MAX_AGE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(20 * 60_000),

  // Phase 0 reads secrets from the environment. Phase 2 replaces this with Key Vault
  // (see SecretProvider); nothing else in the code base reads these variables.
  SANKHYA_USER: z.string().min(1),
  SANKHYA_PASSWORD: z.string().min(1),
  AYKO_API_KEY: z.string().min(1),
  AUDIT_HMAC_KEY: z.string().min(16).optional(),
  /** Kill switch: comma-separated tool names removed for everyone (needs a restart). */
  MCP_DISABLED_TOOLS: z.string().default(""),
  /** Append-only JSON lines file for the audit trail. Unset = audit goes to the app log. */
  AUDIT_LOG_FILE: z.string().min(1).optional(),
  /** OTLP/HTTP collector base URL (traces and metrics). Unset = telemetry off. */
  OTEL_EXPORTER_OTLP_ENDPOINT: z.url().optional(),
  OTEL_SERVICE_NAME: z.string().min(1).default("mcp-sankhya"),
  OTEL_TRACE_SAMPLE_RATIO: z.coerce.number().min(0).max(1).default(1),
  OTEL_METRIC_INTERVAL_MS: z.coerce.number().int().min(1000).max(600_000).default(30_000),
});

export interface EntraConfig {
  tenantId: string;
  clientId: string;
  clientSecret: string;
  groupIds: string[];
  intervalMs: number;
  maxDisablePercent: number;
}

export interface AppConfig {
  env: "dev" | "uat" | "prd";
  host: string;
  allowedHosts: string[];
  databaseUrl: string | undefined;
  devToken: string | undefined;
  autoMigrate: boolean;
  port: number;
  logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace";
  entra: EntraConfig | undefined;
  limits: {
    perMinute: number;
    maxConcurrent: number;
    dailyCalls: number;
    cacheMaxEntries: number;
  };
  sankhya: {
    breakerFailures: number;
    breakerResetMs: number;
    baseUrl: URL;
    loginPath: string;
    addonPath: string;
    connectTimeoutMs: number;
    timeoutMs: number;
    maxConcurrency: number;
    sessionMaxAgeMs: number;
    loginCooldownMs: number;
  };
  disabledTools: string[];
  telemetry: {
    otlpEndpoint: string | undefined;
    serviceName: string;
    sampleRatio: number;
    metricIntervalMs: number;
    auditLogFile: string | undefined;
  };
  secrets: { user: string; password: string; apiKey: string; auditHmacKey: string | undefined };
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    // Names and reasons only: never echo values (they may be secrets).
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration: ${issues.join("; ")}`);
  }
  const e = parsed.data;
  const baseUrl = new URL(e.SANKHYA_BASE_URL);

  if (baseUrl.protocol !== "https:") {
    const allowed = e.MCP_ENV === "dev" && e.SANKHYA_ALLOW_INSECURE_HTTP;
    if (!allowed) {
      throw new Error(
        "SANKHYA_BASE_URL must use https. Plain http is only accepted with MCP_ENV=dev and SANKHYA_ALLOW_INSECURE_HTTP=true.",
      );
    }
  }

  if (e.MCP_ENV !== "dev") {
    if (!e.DATABASE_URL) throw new Error("DATABASE_URL is required outside MCP_ENV=dev.");
    if (e.MCP_DEV_TOKEN) throw new Error("MCP_DEV_TOKEN is only accepted with MCP_ENV=dev.");
    // Without a stable key the audit hashes change on every restart and "who looked up X" breaks.
    if (!e.AUDIT_HMAC_KEY) throw new Error("AUDIT_HMAC_KEY is required outside MCP_ENV=dev.");
  }
  if (e.MCP_DEV_TOKEN !== undefined && !/^mcp_[A-Za-z0-9_-]{43,}$/.test(e.MCP_DEV_TOKEN)) {
    throw new Error("MCP_DEV_TOKEN must look like a token: mcp_ + 43 or more URL-safe characters.");
  }

  if (e.OTEL_EXPORTER_OTLP_ENDPOINT) {
    const otlp = new URL(e.OTEL_EXPORTER_OTLP_ENDPOINT);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(otlp.hostname);
    if (otlp.protocol !== "https:" && !(e.MCP_ENV === "dev" || loopback)) {
      throw new Error(
        "OTEL_EXPORTER_OTLP_ENDPOINT must use https outside MCP_ENV=dev or loopback.",
      );
    }
  }

  const entra = buildEntra(e);

  return {
    env: e.MCP_ENV,
    host: e.MCP_HOST,
    allowedHosts: e.MCP_ALLOWED_HOSTS.split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    databaseUrl: e.DATABASE_URL,
    devToken: e.MCP_DEV_TOKEN,
    autoMigrate: e.MCP_AUTO_MIGRATE ? e.MCP_AUTO_MIGRATE === "true" : e.MCP_ENV === "dev",
    port: e.MCP_PORT,
    logLevel: e.LOG_LEVEL,
    entra,
    limits: {
      perMinute: e.MCP_RATE_LIMIT_PER_MINUTE,
      maxConcurrent: e.MCP_MAX_CONCURRENT_PER_USER,
      dailyCalls: e.MCP_DAILY_CALL_LIMIT,
      cacheMaxEntries: e.MCP_CACHE_MAX_ENTRIES,
    },
    sankhya: {
      breakerFailures: e.SANKHYA_BREAKER_FAILURES,
      breakerResetMs: e.SANKHYA_BREAKER_RESET_MS,
      baseUrl,
      loginPath: e.SANKHYA_LOGIN_PATH,
      addonPath: e.SANKHYA_ADDON_PATH,
      connectTimeoutMs: e.SANKHYA_CONNECT_TIMEOUT_MS,
      timeoutMs: e.SANKHYA_TIMEOUT_MS,
      maxConcurrency: e.SANKHYA_MAX_CONCURRENCY,
      sessionMaxAgeMs: e.SANKHYA_SESSION_MAX_AGE_MS,
      loginCooldownMs: e.SANKHYA_LOGIN_COOLDOWN_MS,
    },
    disabledTools: e.MCP_DISABLED_TOOLS.split(",")
      .map((t) => t.trim())
      .filter(Boolean),
    telemetry: {
      otlpEndpoint: e.OTEL_EXPORTER_OTLP_ENDPOINT,
      serviceName: e.OTEL_SERVICE_NAME,
      sampleRatio: e.OTEL_TRACE_SAMPLE_RATIO,
      metricIntervalMs: e.OTEL_METRIC_INTERVAL_MS,
      auditLogFile: e.AUDIT_LOG_FILE,
    },
    secrets: {
      user: e.SANKHYA_USER,
      password: e.SANKHYA_PASSWORD,
      apiKey: e.AYKO_API_KEY,
      auditHmacKey: e.AUDIT_HMAC_KEY,
    },
  };
}

type EntraEnv = z.infer<z.ZodObject<typeof entraShape>>;

function buildEntra(e: EntraEnv): EntraConfig | undefined {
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

/** Entra settings alone (for the admin CLI, which needs no Sankhya configuration). */
export function loadEntraConfig(source: NodeJS.ProcessEnv = process.env): EntraConfig | undefined {
  const parsed = z.object(entraShape).safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration: ${issues.join("; ")}`);
  }
  return buildEntra(parsed.data);
}
