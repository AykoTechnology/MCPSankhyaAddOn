import { describe, expect, it } from "vitest";
import { loadAdminUiConfig } from "../../src/admin/ui/config.js";

const GUID = "11111111-1111-1111-1111-111111111111";
const base = {
  MCP_ENV: "prd",
  DATABASE_URL: "postgres://u:p@db/x",
  ADMIN_PUBLIC_URL: "https://admin.example.com",
  ADMIN_OIDC_ISSUER: "https://login.microsoftonline.com/22222222-2222-2222-2222-222222222222/v2.0",
  ADMIN_OIDC_CLIENT_ID: "client",
  ADMIN_OIDC_CLIENT_SECRET: "placeholder-secret",
  ADMIN_OIDS: GUID,
};

describe("admin UI configuration", () => {
  it("loads a production setup and derives the redirect URI and allowed host", () => {
    const c = loadAdminUiConfig(base);
    expect(c.oidc.redirectUri).toBe("https://admin.example.com/auth/callback");
    expect(c.allowedHosts).toContain("admin.example.com");
    expect(c.secureCookies).toBe(true);
    expect(c.session.idleMs).toBe(30 * 60_000);
    expect(c.session.maxMs).toBe(8 * 3_600_000);
  });

  it("requires https for the UI and the issuer outside dev", () => {
    expect(() =>
      loadAdminUiConfig({ ...base, ADMIN_PUBLIC_URL: "http://admin.example.com" }),
    ).toThrow(/https/);
    expect(() =>
      loadAdminUiConfig({ ...base, ADMIN_OIDC_ISSUER: "http://login.example.com/t/v2.0" }),
    ).toThrow(/https/);
  });

  it("accepts plain http only on loopback and only in dev", () => {
    const dev = {
      ...base,
      MCP_ENV: "dev",
      ADMIN_PUBLIC_URL: "http://127.0.0.1:8081",
      ADMIN_OIDC_ISSUER: "http://127.0.0.1:9099",
    };
    const c = loadAdminUiConfig(dev);
    expect(c.secureCookies).toBe(false);
    expect(() =>
      loadAdminUiConfig({ ...dev, ADMIN_PUBLIC_URL: "http://admin.example.com" }),
    ).toThrow(/loopback/);
    expect(() =>
      loadAdminUiConfig({ ...dev, ADMIN_OIDC_ISSUER: "http://login.example.com" }),
    ).toThrow(/loopback/);
  });

  it("refuses to start with nobody allowed to sign in, or with malformed ids", () => {
    expect(() => loadAdminUiConfig({ ...base, ADMIN_OIDS: "" })).toThrow(/ADMIN_OIDS/);
    expect(() => loadAdminUiConfig({ ...base, ADMIN_OIDS: "not-a-guid" })).toThrow(/GUID/);
    expect(
      loadAdminUiConfig({ ...base, ADMIN_OIDS: "", ADMIN_GROUP_IDS: GUID }).admins.groupIds,
    ).toEqual([GUID]);
  });

  it("requires a public URL without a path and bounds the session lifetime", () => {
    expect(() =>
      loadAdminUiConfig({ ...base, ADMIN_PUBLIC_URL: "https://admin.example.com/ui" }),
    ).toThrow(/bare origin/);
    expect(() => loadAdminUiConfig({ ...base, ADMIN_SESSION_MAX_HOURS: "48" })).toThrow();
    expect(() => loadAdminUiConfig({ ...base, ADMIN_SESSION_IDLE_MIN: "0" })).toThrow();
  });

  it("never echoes secret values in validation errors", () => {
    try {
      loadAdminUiConfig({ ...base, ADMIN_OIDC_CLIENT_SECRET: "short" });
      expect.unreachable();
    } catch (e) {
      expect(String(e)).not.toContain("short");
      expect(String(e)).toContain("ADMIN_OIDC_CLIENT_SECRET");
    }
  });

  it("carries the directory sync settings, all four together or none", () => {
    expect(loadAdminUiConfig(base).entra).toBeUndefined();
    const on = loadAdminUiConfig({
      ...base,
      ENTRA_TENANT_ID: GUID,
      ENTRA_CLIENT_ID: GUID,
      ENTRA_CLIENT_SECRET: "placeholder-secret",
      ENTRA_GROUP_IDS: `${GUID}, 22222222-2222-2222-2222-222222222222`,
      ENTRA_SYNC_INTERVAL_MIN: "10",
    });
    expect(on.entra?.groupIds).toHaveLength(2);
    expect(on.entra?.intervalMs).toBe(10 * 60_000);
    expect(on.entra?.maxDisablePercent).toBe(50);
    expect(() => loadAdminUiConfig({ ...base, ENTRA_TENANT_ID: GUID })).toThrow(/together/);
    expect(() =>
      loadAdminUiConfig({
        ...base,
        ENTRA_TENANT_ID: GUID,
        ENTRA_CLIENT_ID: GUID,
        ENTRA_CLIENT_SECRET: "placeholder-secret",
        ENTRA_GROUP_IDS: "not-a-guid",
      }),
    ).toThrow(/GUIDs/);
  });

  it("does not echo the directory secret when its settings are invalid", () => {
    try {
      loadAdminUiConfig({ ...base, ENTRA_CLIENT_SECRET: "short" });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain("short");
    }
  });
});
