/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-non-null-assertion --
   parsed YAML is untyped by nature; the assertions below are what pins its shape. */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
// @ts-expect-error plain ESM scripts without types
import { checkSecretEnv } from "../../scripts/k8s/check-secret-env.mjs";
// @ts-expect-error plain ESM scripts without types
import { SECRETS } from "../../scripts/k8s/secret-keys.mjs";

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const read = (p: string): string => readFileSync(p, "utf8");

describe("Kubernetes Secrets: who reads which keys", () => {
  const all = (t: "mcp" | "admin" | "migrate"): string[] => [
    ...(SECRETS[t].required as string[]),
    ...(SECRETS[t].optional as string[]),
  ];

  it("lists, for the data plane, only keys its configuration reads and none of the UI's", () => {
    const env = read("src/config/env.ts");
    for (const k of all("mcp")) {
      if (k === "DATABASE_URL" || k === "OTEL_EXPORTER_OTLP_HEADERS") continue;
      expect(env, k).toContain(k);
    }
    expect(env).toContain("DATABASE_URL");
    for (const k of all("mcp")) expect(k).not.toMatch(/^(ADMIN_|ENTRA_)/);
  });

  it("lists, for the UI, only keys its configuration reads and no ERP credential", () => {
    const ui = read("src/admin/ui/config.ts") + read("src/entra/config.ts");
    for (const k of all("admin")) expect(ui, k).toContain(k);
    for (const k of all("admin")) expect(k).not.toMatch(/^(SANKHYA_|AYKO_|AUDIT_)/);
  });

  it("gives the migration Job the database URL and nothing else", () => {
    expect(all("migrate")).toEqual(["DATABASE_URL"]);
  });

  it("matches the Secret names the workloads mount", () => {
    const text =
      ["mcp.yaml", "admin.yaml"].map((f) => read(`deploy/k8s/base/${f}`)).join("\n") +
      read("deploy/k8s/migrate/job.yaml");
    for (const t of ["mcp", "admin", "migrate"] as const) expect(text).toContain(SECRETS[t].secret);
  });
});

describe("Kubernetes Secrets: who may read them", () => {
  const docs: Doc[] = parseAllDocuments(read("deploy/k8s/base/rbac.yaml")).map((d) => d.toJS());
  const role = docs.find((d) => d["kind"] === "Role")!;

  it("grants no list/watch/delete or wildcard on Secrets, and no verb beyond the rotation needs", () => {
    for (const rule of role["rules"] as Doc[]) {
      expect(rule["resources"]).toEqual(["secrets"]);
      for (const v of rule["verbs"] as string[])
        expect(["get", "update", "patch", "create"]).toContain(v);
      expect(JSON.stringify(rule)).not.toMatch(/\*|list|watch|delete/);
    }
    const named = (role["rules"] as Doc[]).find((r) => r["resourceNames"])!;
    expect(named["resourceNames"].sort()).toEqual([
      "admin-secrets",
      "mcp-secrets",
      "migrate-secrets",
    ]);
    expect(named["verbs"]).not.toContain("create");
  });

  it("binds the role to one group, never to a workload or to everybody", () => {
    const b = docs.find((d) => d["kind"] === "RoleBinding")!;
    expect(b["subjects"]).toHaveLength(1);
    expect(b["subjects"][0].kind).toBe("Group");
    expect(JSON.stringify(b)).not.toMatch(
      /system:authenticated|system:unauthenticated|ServiceAccount/,
    );
  });

  it("never stores a Secret object or a secret value in the manifests", () => {
    for (const f of ["base/rbac.yaml", "base/configmaps.yaml", "base/kustomization.yaml"]) {
      expect(read(`deploy/k8s/${f}`)).not.toMatch(
        /kind: Secret\b|secretGenerator|stringData|^\s*data:\s*\n\s+\w+: [A-Za-z0-9+/=]{20,}/m,
      );
    }
  });
});

describe("check-secret-env", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const file = (text: string, mode = 0o600): string => {
    const d = mkdtempSync(join(tmpdir(), "sec-"));
    dirs.push(d);
    const p = join(d, "x.env");
    writeFileSync(p, text);
    chmodSync(p, mode);
    return p;
  };
  const db = (user: string): string =>
    `DATABASE_URL=postgres://${user}:p4ss@db.internal:5432/mcp?sslmode=require`;
  const good = {
    mcp: `${db("mcp_app")}\nSANKHYA_USER=svc_read\nSANKHYA_PASSWORD=s3cr3t-value\nAYKO_API_KEY=key-value-123\nAUDIT_HMAC_KEY=${"k".repeat(40)}\n`,
    admin: `${db("admin_app")}\nADMIN_OIDC_CLIENT_ID=0a0a0a0a\nADMIN_OIDC_CLIENT_SECRET=oidc-secret\nADMIN_GROUP_IDS=11111111-1111-1111-1111-111111111111\n`,
    migrate: `${db("mcp_migrator")}\n`,
  };

  it("accepts a complete file for each process and reports key names, never values", () => {
    for (const t of ["mcp", "admin", "migrate"] as const) {
      const r = checkSecretEnv(t, file(good[t]));
      expect(r.secret).toBe(SECRETS[t].secret);
      expect(JSON.stringify(r)).not.toMatch(/s3cr3t|p4ss|oidc-secret|key-value/);
    }
  });

  it("in chart mode takes no DATABASE_URL and no migrate secret: the release owns the database logins", () => {
    const noUrl = (t: "mcp" | "admin"): string =>
      good[t]
        .split("\n")
        .filter((l) => !l.startsWith("DATABASE_URL="))
        .join("\n");
    for (const t of ["mcp", "admin"] as const) {
      const r = checkSecretEnv(t, file(noUrl(t)), { chart: true });
      expect(r.keys).not.toContain("DATABASE_URL");
    }
    expect(() => checkSecretEnv("mcp", file(good.mcp), { chart: true })).toThrow(
      /DATABASE_URL: not in the chart's Secrets/,
    );
    expect(() => checkSecretEnv("migrate", file(good.migrate), { chart: true })).toThrow(
      /no migrate-secrets/,
    );
    // Still required without the URL: the other keys, in chart mode too.
    expect(() => checkSecretEnv("mcp", file("SANKHYA_USER=x1\n"), { chart: true })).toThrow(
      /SANKHYA_PASSWORD: missing/,
    );
    // And without chart mode the URL stays mandatory.
    expect(() => checkSecretEnv("mcp", file(noUrl("mcp")))).toThrow(/DATABASE_URL: missing/);
  });

  it("refuses a file other users can read, and never echoes the value", () => {
    expect(() => checkSecretEnv("mcp", file(good.mcp, 0o644))).toThrow(/chmod 600/);
  });

  it("refuses a key that belongs to another process", () => {
    expect(() => checkSecretEnv("mcp", file(`${good.mcp}ADMIN_OIDC_CLIENT_SECRET=x1\n`))).toThrow(
      /not a mcp-secrets key/,
    );
    expect(() => checkSecretEnv("admin", file(`${good.admin}SANKHYA_PASSWORD=x1\n`))).toThrow(
      /not a admin-secrets key/,
    );
    expect(() => checkSecretEnv("migrate", file(good.mcp))).toThrow(/not a migrate-secrets key/);
  });

  it("refuses missing, empty and placeholder values", () => {
    expect(() => checkSecretEnv("mcp", file(good.mcp.replace(/AYKO_API_KEY=.*\n/, "")))).toThrow(
      /AYKO_API_KEY: missing/,
    );
    expect(() => checkSecretEnv("mcp", file(good.mcp.replace("svc_read", "")))).toThrow(
      /SANKHYA_USER: missing/,
    );
    expect(() =>
      checkSecretEnv("mcp", file(good.mcp.replace("s3cr3t-value", "REPLACE-me"))),
    ).toThrow(/placeholder/);
  });

  it("requires TLS to the database, a long audit key and consistent Entra/admin settings", () => {
    expect(() =>
      checkSecretEnv("migrate", file("DATABASE_URL=postgres://mcp_migrator:p4ss@db:5432/mcp\n")),
    ).toThrow(/sslmode/);
    expect(() => checkSecretEnv("mcp", file(good.mcp.replace("k".repeat(40), "short")))).toThrow(
      /AUDIT_HMAC_KEY/,
    );
    expect(() =>
      checkSecretEnv("admin", file(good.admin.replace(/ADMIN_GROUP_IDS=.*\n/, ""))),
    ).toThrow(/ADMIN_OIDS or ADMIN_GROUP_IDS/);
    expect(() =>
      checkSecretEnv(
        "admin",
        file(`${good.admin}ENTRA_TENANT_ID=22222222-2222-2222-2222-222222222222\n`),
      ),
    ).toThrow(/all of/);
  });

  it("rejects malformed lines and duplicates", () => {
    expect(() => checkSecretEnv("migrate", file(`${good.migrate}not a line\n`))).toThrow(
      /not a KEY=value/,
    );
    expect(() => checkSecretEnv("migrate", file(`${good.migrate}${good.migrate}`))).toThrow(
      /set twice/,
    );
  });

  it("does not leak a value in any error message", () => {
    for (const bad of [
      good.mcp.replace("s3cr3t-value", "REPLACE-me"),
      `${good.mcp}ADMIN_OIDC_CLIENT_SECRET=leak-me-9\n`,
    ]) {
      try {
        checkSecretEnv("mcp", file(bad));
        expect.unreachable();
      } catch (e) {
        expect((e as Error).message).not.toMatch(/leak-me|REPLACE-me|p4ss|key-value|svc_read/);
      }
    }
  });

  it("requires each process to use its own database login, so privileges cannot be mixed up", () => {
    for (const [target, wrong] of [
      ["mcp", "admin_app"],
      ["mcp", "mcp_migrator"],
      ["admin", "mcp_app"],
      ["admin", "mcp_migrator"],
      ["migrate", "mcp_app"],
      ["migrate", "admin_app"],
      ["migrate", "postgres"],
    ] as const) {
      const text = good[target].replace(/postgres:\/\/[^:]+:/, `postgres://${wrong}:`);
      expect(() => checkSecretEnv(target, file(text)), `${target} with ${wrong}`).toThrow(
        /the user must be/,
      );
    }
  });
});
