/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-non-null-assertion --
   parsed YAML is untyped by nature; the assertions below are what pins its shape. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments, parse } from "yaml";

const ROOT = "deploy/k8s";
type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function load(dir: string): Doc[] {
  return readdirSync(join(ROOT, dir))
    .filter((f) => f.endsWith(".yaml") && f !== "kustomization.yaml")
    .flatMap((f) =>
      parseAllDocuments(readFileSync(join(ROOT, dir, f), "utf8")).map((d) => {
        expect(d.errors, `${dir}/${f}`).toEqual([]);
        return d.toJS() as Doc;
      }),
    );
}

const base = load("base");
const migrate = load("migrate");
const all = [...base, ...migrate];
const kind = (k: string, d = base): Doc[] => d.filter((x) => x["kind"] === k);
const pods = (): { name: string; spec: Doc }[] =>
  [...kind("Deployment"), ...migrate.filter((x) => x["kind"] === "Job")].map((d) => ({
    name: (d["metadata"].name ?? d["metadata"].generateName) as string,
    spec: d["spec"].template.spec as Doc,
  }));
const policy = (name: string): Doc =>
  kind("NetworkPolicy").find((p) => p["metadata"].name === name)!;

describe("kubernetes manifests: internal only", () => {
  it("parses, and every namespaced object lives in the mcp-sankhya namespace", () => {
    expect(all.length).toBeGreaterThan(10);
    for (const d of all) {
      if (d["kind"] === "Namespace") continue;
      expect(
        d["metadata"].namespace,
        `${d["kind"]}/${d["metadata"].name ?? d["metadata"].generateName}`,
      ).toBe("mcp-sankhya");
    }
  });

  it("exposes nothing: only ClusterIP Services, no Ingress, no Gateway route", () => {
    for (const s of kind("Service")) expect(s["spec"].type).toBe("ClusterIP");
    const kinds = new Set(all.map((d) => d["kind"]));
    for (const forbidden of ["Ingress", "HTTPRoute", "Gateway", "IngressRoute"]) {
      expect(kinds.has(forbidden), forbidden).toBe(false);
    }
    expect(JSON.stringify(all)).not.toMatch(/hostNetwork|hostPort|hostPID|NodePort|LoadBalancer/);
  });

  it("enforces Pod Security restricted on the namespace", () => {
    const ns = kind("Namespace")[0]!;
    expect(ns["metadata"].labels["pod-security.kubernetes.io/enforce"]).toBe("restricted");
  });
});

describe("kubernetes manifests: hardened pods", () => {
  it("runs every pod as a numeric non-root user with a read-only root and no capabilities", () => {
    expect(
      pods()
        .map((p) => p.name)
        .sort(),
    ).toEqual(["mcp-sankhya", "mcp-sankhya-admin", "mcp-sankhya-migrate-"].sort());
    for (const { name, spec } of pods()) {
      expect(spec["securityContext"], name).toMatchObject({
        runAsNonRoot: true,
        runAsUser: 65532,
        seccompProfile: { type: "RuntimeDefault" },
      });
      expect(spec["automountServiceAccountToken"], name).toBe(false);
      expect(spec["enableServiceLinks"], name).toBe(false);
      for (const c of spec["containers"]) {
        expect(c["securityContext"], name).toMatchObject({
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ["ALL"] },
        });
        expect(c["resources"].limits.memory, name).toBeTruthy();
        expect(c["securityContext"].privileged).toBeUndefined();
      }
    }
    for (const sa of kind("ServiceAccount")) expect(sa["automountServiceAccountToken"]).toBe(false);
  });

  it("keeps every secret out of the manifests: values come from Secrets, never from literals", () => {
    const text = JSON.stringify(all);
    expect(text).not.toMatch(/postgres(ql)?:\/\/[^"]*:[^"@]+@/);
    for (const d of all) expect(d["kind"], "no Secret object in Git").not.toBe("Secret");
    for (const cm of kind("ConfigMap")) {
      for (const key of Object.keys(cm["data"])) {
        expect(key, `${cm["metadata"].name}.${key}`).not.toMatch(
          /PASSWORD|SECRET|TOKEN|API_KEY|HMAC|DATABASE_URL|HEADERS|^ADMIN_OIDS$|^ENTRA_/,
        );
      }
    }
    for (const { name, spec } of pods()) {
      for (const c of spec["containers"]) {
        for (const e of c["env"] ?? [])
          expect(e["value"], `${name} env ${e["name"]}`).toBeUndefined();
      }
    }
  });

  it("gives each process only its own secrets and config", () => {
    const refs = (n: string): string[] =>
      pods()
        .find((p) => p.name === n)!
        .spec["containers"].flatMap((c: Doc) =>
          (c["envFrom"] as Doc[]).map((e) => (e["secretRef"] ?? e["configMapRef"]).name as string),
        );
    expect(refs("mcp-sankhya").sort()).toEqual(["mcp-config", "mcp-secrets"]);
    expect(refs("mcp-sankhya-admin").sort()).toEqual(["admin-config", "admin-secrets"]);
    expect(refs("mcp-sankhya-migrate-")).toEqual(["migrate-secrets"]);
  });

  it("starts the data plane with migrations off and https towards the ERP", () => {
    const cm = kind("ConfigMap").find((c) => c["metadata"].name === "mcp-config")!["data"];
    expect(cm["MCP_ENV"]).toBe("prd");
    expect(cm["MCP_AUTO_MIGRATE"]).toBe("false");
    expect(cm["AUDIT_LOG_FILE"]).toBe("stdout"); // read-only root: no file to write
    expect(cm["SANKHYA_BASE_URL"]).toMatch(/^https:\/\//);
    expect(cm["MCP_ALLOWED_HOSTS"]).toContain("mcp-sankhya");
    expect(JSON.stringify(cm)).not.toContain("SANKHYA_ALLOW_INSECURE_HTTP");
    const admin = kind("ConfigMap").find((c) => c["metadata"].name === "admin-config")!["data"];
    expect(admin["ADMIN_PUBLIC_URL"]).toMatch(/^https:\/\//);
    expect(Object.keys(admin).some((k) => /^(SANKHYA_|AYKO_)/.test(k))).toBe(false);
  });

  it("runs migrations and grants in one release step with the schema owner", () => {
    const job = migrate.find((x) => x["kind"] === "Job")!;
    expect(job["spec"].template.spec.containers[0].args).toEqual(["dist/cli/admin.js", "release"]);
  });

  it("pulls images by digest through kustomize, from the right image per process", () => {
    for (const dir of ["base", "migrate"]) {
      const k = parse(readFileSync(join(ROOT, dir, "kustomization.yaml"), "utf8")) as Doc;
      for (const i of k["images"] as Doc[]) expect(i["digest"]).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
    const image = (n: string): string =>
      pods().find((p) => p.name === n)!.spec["containers"][0].image;
    expect(image("mcp-sankhya")).toBe("ghcr.io/aykotechnology/mcpsankhyaaddon/mcp");
    expect(image("mcp-sankhya-admin")).toBe("ghcr.io/aykotechnology/mcpsankhyaaddon/admin");
    expect(image("mcp-sankhya-migrate-")).toBe("ghcr.io/aykotechnology/mcpsankhyaaddon/admin");
    for (const { spec } of pods()) expect(spec["containers"][0].image).not.toMatch(/:latest|@/);
  });

  it("probes with a Host the process accepts, because the host check covers probes too", () => {
    const host = (n: string): string[] =>
      Object.values(pods().find((p) => p.name === n)!.spec["containers"][0] as Record<string, Doc>)
        .map((v) => v["httpGet"]?.httpHeaders?.[0]?.value as string | undefined)
        .filter((v): v is string => typeof v === "string");
    const cm = kind("ConfigMap").find((c) => c["metadata"].name === "mcp-config")!["data"];
    for (const h of host("mcp-sankhya"))
      expect((cm["MCP_ALLOWED_HOSTS"] as string).split(",")).toContain(h);
    const publicHost = new URL(
      kind("ConfigMap").find((c) => c["metadata"].name === "admin-config")!["data"][
        "ADMIN_PUBLIC_URL"
      ],
    ).host;
    expect(host("mcp-sankhya-admin").length).toBe(3);
    for (const h of host("mcp-sankhya-admin")) expect(h.toLowerCase()).toBe(publicHost);
  });
});

describe("kubernetes manifests: network policy", () => {
  const cidrs = (p: Doc): string[] =>
    (p["spec"].egress ?? []).flatMap((r: Doc) =>
      (r["to"] ?? []).map((t: Doc) => t["ipBlock"]?.cidr as string),
    );

  it("denies everything by default in both directions", () => {
    const d = policy("default-deny");
    expect(d["spec"].podSelector).toEqual({});
    expect(d["spec"].policyTypes.sort()).toEqual(["Egress", "Ingress"]);
    expect(d["spec"].ingress).toBeUndefined();
    expect(d["spec"].egress).toBeUndefined();
  });

  it("lets the data plane reach the ERP, the database and OTLP, and nothing from the UI side", () => {
    const mcp = policy("mcp-sankhya");
    expect(cidrs(mcp)).toHaveLength(3);
    expect(mcp["spec"].ingress[0].from[0].namespaceSelector.matchLabels).toEqual({
      "mcp-sankhya/access": "true",
    });
    expect(JSON.stringify(mcp["spec"].ingress)).not.toContain("ipBlock");
  });

  it("gives the UI the database and the Graph path but no route to the ERP", () => {
    const admin = policy("mcp-sankhya-admin");
    const mcp = policy("mcp-sankhya");
    const erp = (mcp["spec"].egress as Doc[])[0]!["to"][0].ipBlock.cidr as string;
    expect(cidrs(admin)).toHaveLength(2);
    expect(cidrs(admin)).not.toContain(erp);
    expect(admin["spec"].ingress[0].from[0].namespaceSelector.matchLabels).toEqual({
      "mcp-sankhya/admin-access": "true",
    });
    for (const rule of admin["spec"].egress as Doc[]) {
      expect(JSON.stringify(rule)).not.toMatch(/0\.0\.0\.0\/0/);
    }
  });

  it("limits the migration Job to the database and refuses all inbound traffic", () => {
    const m = policy("mcp-sankhya-migrate");
    expect(cidrs(m)).toHaveLength(1);
    expect(m["spec"].ingress).toBeUndefined();
    expect(m["spec"].policyTypes).toContain("Ingress");
  });

  it("never opens an egress rule to the whole internet", () => {
    for (const p of kind("NetworkPolicy")) {
      expect(JSON.stringify(p["spec"])).not.toMatch(/0\.0\.0\.0\/0|::\/0/);
    }
  });

  it("selects the pods by the labels the workloads actually carry", () => {
    for (const [n, selector] of [
      ["mcp-sankhya", "mcp-sankhya"],
      ["mcp-sankhya-admin", "mcp-sankhya-admin"],
    ] as const) {
      const d = kind("Deployment").find((x) => x["metadata"].name === n)!;
      expect(d["spec"].template.metadata.labels["app.kubernetes.io/name"]).toBe(selector);
      expect(policy(n)["spec"].podSelector.matchLabels["app.kubernetes.io/name"]).toBe(selector);
    }
    const job = migrate.find((x) => x["kind"] === "Job")!;
    expect(job["spec"].template.metadata.labels["app.kubernetes.io/name"]).toBe(
      "mcp-sankhya-migrate",
    );
  });
});
