// The keys each Kubernetes Secret must hold, and nothing more. A process gets only its own secrets,
// so a compromised data plane holds no OIDC or Graph secret and the UI holds no ERP credential.
// test/unit/k8s-secrets.test.ts ties these lists to the configuration code that reads them.
export const SECRETS = {
  mcp: {
    secret: "mcp-secrets",
    dbUser: "mcp_app",
    required: [
      "DATABASE_URL",
      "SANKHYA_USER",
      "SANKHYA_PASSWORD",
      "AYKO_API_KEY",
      "AUDIT_HMAC_KEY",
    ],
    optional: ["OTEL_EXPORTER_OTLP_HEADERS"],
  },
  admin: {
    secret: "admin-secrets",
    dbUser: "admin_app",
    required: ["DATABASE_URL", "ADMIN_OIDC_CLIENT_ID", "ADMIN_OIDC_CLIENT_SECRET"],
    // At least one of ADMIN_OIDS / ADMIN_GROUP_IDS; the four ENTRA_* values come all together or not at all.
    optional: [
      "ADMIN_OIDS",
      "ADMIN_GROUP_IDS",
      "ENTRA_TENANT_ID",
      "ENTRA_CLIENT_ID",
      "ENTRA_CLIENT_SECRET",
      "ENTRA_GROUP_IDS",
      "ENTRA_SYNC_INTERVAL_MIN",
      "ENTRA_MAX_DISABLE_PERCENT",
    ],
  },
  migrate: {
    secret: "migrate-secrets",
    dbUser: "mcp_migrator",
    required: ["DATABASE_URL"],
    optional: [],
  },
};
