/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-non-null-assertion --
   rendered YAML is untyped by nature; the assertions below are what pins its shape. */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";

const CHART = "deploy/helm/mcp-sankhya";
const HELM = process.env["HELM_BIN"] ?? "helm";
type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const templates = readdirSync(join(CHART, "templates"))
  .filter((f) => f.endsWith(".yaml") || f.endsWith(".tpl") || f.endsWith(".txt"))
  .map((f) => ({ f, text: readFileSync(join(CHART, "templates", f), "utf8") }));
const values = readFileSync(join(CHART, "values.yaml"), "utf8");

describe("Helm chart (static)", () => {
  it("has no Ingress, LoadBalancer, NodePort or ExternalName anywhere", () => {
    for (const { f, text } of templates) {
      expect(text, f).not.toMatch(/kind:\s*Ingress/);
      expect(text, f).not.toMatch(/type:\s*(LoadBalancer|NodePort|ExternalName)/);
      expect(text, f).not.toMatch(/hostNetwork|hostPort|hostPID|privileged:\s*true/);
    }
  });

  it("never reads a credential from .Values: the Secrets are generated or hand-made", () => {
    for (const { f, text } of templates) {
      // db-secrets.yaml holds the generated passwords; nothing may take them from values.
      expect(text, f).not.toMatch(/\.Values\.[\w.]*(password|passwd|apiKey|token|clientSecret)\b/i);
    }
    expect(values).not.toMatch(/^\s*(password|apiKey|token|secret)\s*:\s*\S/im);
  });

  it("pulls images by digest only: no tag or latest in values or templates", () => {
    expect(values).not.toMatch(/^\s*tag\s*:/m);
    expect(values).not.toMatch(/:latest\b/);
    for (const { f, text } of templates) {
      expect(text, f).not.toMatch(/:latest\b|\.tag\b/);
    }
    const image = templates.find((t) => t.f === "_helpers.tpl")!.text;
    expect(image).toMatch(/@%s"[^}]*\$img\.digest/);
  });

  it("keeps the generated database Secrets across a helm uninstall", () => {
    const text = templates.find((t) => t.f === "db-secrets.yaml")!.text;
    const secrets = text.split(/^---$/m).filter((d) => /kind:\s*Secret/.test(d));
    expect(secrets.length).toBeGreaterThanOrEqual(4);
    for (const s of secrets) expect(s).toContain("$keep");
    expect(text).toMatch(/\$keep := dict "helm.sh\/resource-policy" "keep"/);
    // A stable password across upgrades: it is read back before it is regenerated.
    expect(text).toMatch(/lookup "v1" "Secret"/);
    expect(text).toMatch(/randAlphaNum/);
  });

  it("runs the migration as hooks that never roll the Deployments over a missing schema", () => {
    const text = templates.find((t) => t.f === "jobs.yaml")!.text;
    expect(text).toMatch(/"helm.sh\/hook":\s*post-install,pre-upgrade,post-upgrade/);
    expect(text).toMatch(/"helm.sh\/hook":\s*post-install,pre-upgrade/);
    expect(text).toMatch(/before-hook-creation,hook-succeeded/);
    // hook-failed is NOT in the delete policy: a failed Job is kept so its logs can be read.
    expect(text).not.toMatch(/hook-failed/);
    expect(text).toMatch(/MCP_AUTO_MIGRATE|release/);
  });

  it("refuses to render with the wrong name, namespace, digest, URL or secret-looking config", () => {
    const text = templates.find((t) => t.f === "validations.yaml")!.text;
    for (const needle of [
      "must be named mcp-sankhya",
      "namespace must be mcp-sankhya",
      "sha256:<64 hex>",
      "all-zero placeholder",
      "https://",
      "erp.cidr is required",
    ]) {
      expect(text, needle).toContain(needle);
    }
    expect(templates.find((t) => t.f === "_helpers.tpl")!.text).toMatch(
      /password\|passwd\|secret\|token/,
    );
  });

  it("ships a values schema that refuses unknown keys, and CI values with non-routable data only", () => {
    const schema = JSON.parse(readFileSync(join(CHART, "values.schema.json"), "utf8"));
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.mcp.additionalProperties).toBe(false);
    const ci = readFileSync(join(CHART, "ci/values-ci.yaml"), "utf8");
    expect(ci).toMatch(/\.invalid/);
    expect(ci).toMatch(/192\.0\.2\./);
    expect(ci).not.toMatch(/10\.2\.|ghcr\.io\/aykotechnology/);
  });

  it("keeps the production values free of credentials and of digests (the workflow passes those)", () => {
    const prd = readFileSync(join(CHART, "values-prd.yaml"), "utf8");
    expect(prd).not.toMatch(/digest\s*:/);
    expect(prd).not.toMatch(/(password|secret|token|apiKey)\s*:\s*\S/i);
    expect(prd).toMatch(/REPLACE-/); // placeholders until a reviewed PR fills them
    expect(prd).toMatch(/https:\/\//);
    expect(prd).not.toMatch(/http:\/\/(?!REPLACE)/);
  });
});

function helmAvailable(): boolean {
  try {
    execFileSync(HELM, ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const D1 = `sha256:${"a".repeat(64)}`;
const D2 = `sha256:${"b".repeat(64)}`;
function render(extra: string[] = [], opts: { name?: string; ns?: string } = {}): Doc[] {
  const out = execFileSync(
    HELM,
    [
      "template",
      opts.name ?? "mcp-sankhya",
      CHART,
      "-n",
      opts.ns ?? "mcp-sankhya",
      "--kube-version",
      "1.34.0",
      "-f",
      join(CHART, "ci/values-ci.yaml"),
      ...extra,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return parseAllDocuments(out)
    .map((d) => d.toJS() as Doc)
    .filter(Boolean);
}
function renderError(extra: string[], opts: { name?: string; ns?: string } = {}): string {
  try {
    render(extra, opts);
  } catch (e) {
    return String((e as { stderr?: string }).stderr ?? e);
  }
  return "";
}

describe.runIf(helmAvailable())("Helm chart (rendered with helm template)", () => {
  const docs = render();
  const kind = (k: string): Doc[] => docs.filter((d) => d["kind"] === k);
  const podSpecs = (): { name: string; spec: Doc }[] =>
    [...kind("Deployment"), ...kind("StatefulSet"), ...kind("Job")].map((d) => ({
      name: d["metadata"].name as string,
      spec: d["spec"].template.spec as Doc,
    }));

  describe("internal CA for the ERP (mcp.erpCa.configMapName)", () => {
    const mcp = (d: Doc[]): Doc =>
      d.find((x) => x["kind"] === "Deployment" && x["metadata"].name === "mcp-sankhya")!["spec"]
        .template.spec;
    const envOf = (spec: Doc): Record<string, string> =>
      Object.fromEntries(spec["containers"][0].env.map((e: Doc) => [e["name"], e["value"]]));

    it("mounts nothing and sets no SANKHYA_CA_FILE by default (public CAs only)", () => {
      const spec = mcp(docs);
      expect(envOf(spec)["SANKHYA_CA_FILE"]).toBeUndefined();
      expect(spec["volumes"].map((v: Doc) => v["name"])).not.toContain("erp-ca");
    });

    it("mounts the hand-made ConfigMap read-only and points SANKHYA_CA_FILE at it", () => {
      const spec = mcp(render(["--set", "mcp.erpCa.configMapName=erp-ca"]));
      const vol = spec["volumes"].find((v: Doc) => v["name"] === "erp-ca");
      expect(vol.configMap).toEqual({ name: "erp-ca", items: [{ key: "ca.crt", path: "ca.crt" }] });
      const mount = spec["containers"][0].volumeMounts.find((m: Doc) => m["name"] === "erp-ca");
      expect(mount).toMatchObject({ mountPath: "/etc/erp-ca", readOnly: true });
      expect(envOf(spec)["SANKHYA_CA_FILE"]).toBe("/etc/erp-ca/ca.crt");
    });

    it("keeps the database CA on NODE_EXTRA_CA_CERTS and does not widen it to the corporate CA", () => {
      const env = envOf(mcp(render(["--set", "mcp.erpCa.configMapName=erp-ca"])));
      expect(env["NODE_EXTRA_CA_CERTS"]).toBe("/etc/postgres-ca/ca.crt");
    });

    it("never gives the UI process the ERP CA (it has no route to the ERP)", () => {
      const admin = render(["--set", "mcp.erpCa.configMapName=erp-ca"]).find(
        (x) => x["kind"] === "Deployment" && x["metadata"].name === "mcp-sankhya-admin",
      )!["spec"].template.spec;
      expect(JSON.stringify(admin)).not.toContain("erp-ca");
    });

    it("refuses an invalid name and any other key under erpCa", () => {
      expect(renderError(["--set", "mcp.erpCa.configMapName=Bad_Name"])).toMatch(/configMapName/);
      expect(renderError(["--set", "mcp.erpCa.pem=x"])).toMatch(
        /(Additional property pem is not allowed|additional properties .pem. not allowed)/i,
      );
    });

    it("does not put a certificate or a key in values: only the name of a ConfigMap", () => {
      expect(values).not.toMatch(/BEGIN (CERTIFICATE|PRIVATE KEY)/);
    });
  });

  it("renders exactly the kinds the deploy Role is allowed to manage", () => {
    const role = parse(readFileSync("deploy/arc/rbac.yaml", "utf8").split(/^---$/m)[1]!) as Doc;
    const granted = new Set<string>();
    for (const r of role["rules"]) {
      for (const g of r.apiGroups) for (const res of r.resources) granted.add(`${g}/${res}`);
    }
    const plural: Record<string, string> = {
      ServiceAccount: "/serviceaccounts",
      ConfigMap: "/configmaps",
      Service: "/services",
      Secret: "/secrets",
      Deployment: "apps/deployments",
      StatefulSet: "apps/statefulsets",
      Job: "batch/jobs",
      PodDisruptionBudget: "policy/poddisruptionbudgets",
      NetworkPolicy: "networking.k8s.io/networkpolicies",
      Role: "rbac.authorization.k8s.io/roles",
      RoleBinding: "rbac.authorization.k8s.io/rolebindings",
    };
    for (const k of new Set(docs.map((d) => d["kind"] as string))) {
      expect(plural[k], `unmapped kind ${k}: extend the Role and this test`).toBeDefined();
      expect(granted.has(plural[k]!), `deploy Role lacks ${k}`).toBe(true);
    }
  });

  it("exposes nothing: ClusterIP Services only, no Ingress", () => {
    expect(kind("Ingress")).toEqual([]);
    for (const s of kind("Service")) expect(s["spec"].type ?? "ClusterIP").toBe("ClusterIP");
  });

  it("applies Pod Security restricted to every pod, the database included", () => {
    expect(podSpecs().length).toBeGreaterThanOrEqual(5);
    for (const { name, spec } of podSpecs()) {
      expect(spec.securityContext.runAsNonRoot, name).toBe(true);
      expect(spec.securityContext.seccompProfile.type, name).toBe("RuntimeDefault");
      expect(spec.automountServiceAccountToken, name).toBe(false);
      for (const c of [...spec.containers, ...(spec.initContainers ?? [])]) {
        expect(c.securityContext.allowPrivilegeEscalation, name).toBe(false);
        expect(c.securityContext.readOnlyRootFilesystem, name).toBe(true);
        expect(c.securityContext.capabilities.drop, name).toEqual(["ALL"]);
        expect(c.image, name).toMatch(/@sha256:[a-f0-9]{64}$/);
        expect(c.resources?.limits?.memory, name).toBeDefined();
      }
    }
  });

  it("uses one ServiceAccount per workload and no default one", () => {
    const names = podSpecs().map((p) => p.spec.serviceAccountName);
    for (const n of names) expect(n).toBeTruthy();
    expect(new Set(names).size).toBeGreaterThanOrEqual(4);
  });

  it("matches the Kustomize base for the two application Deployments", () => {
    const base = parseAllDocuments(readFileSync("deploy/k8s/base/mcp.yaml", "utf8"))
      .map((d) => d.toJS() as Doc)
      .find((d) => d["kind"] === "Deployment")!;
    const mine = kind("Deployment").find((d) => d["metadata"].name === "mcp-sankhya")!;
    const a = base["spec"].template.spec;
    const b = mine["spec"].template.spec;
    expect(b.securityContext).toEqual(a.securityContext);
    expect(b.containers[0].securityContext).toEqual(a.containers[0].securityContext);
    expect(b.containers[0].readinessProbe).toEqual(a.containers[0].readinessProbe);
    expect(b.containers[0].livenessProbe).toEqual(a.containers[0].livenessProbe);
    expect(b.containers[0].resources).toEqual(a.containers[0].resources);
  });

  it("denies all traffic by default and lets only the three clients reach the database", () => {
    const nps = kind("NetworkPolicy");
    const deny = nps.find((n) => (n["spec"].podSelector ?? {}).matchLabels === undefined);
    expect(deny?.["spec"].policyTypes.sort()).toEqual(["Egress", "Ingress"]);
    expect(deny?.["spec"].ingress ?? []).toEqual([]);
    expect(deny?.["spec"].egress ?? []).toEqual([]);
    const pg = nps.find((n) => n["metadata"].name.includes("postgres"))!;
    expect(pg["spec"].egress ?? []).toEqual([]);
    const from = JSON.stringify(pg["spec"].ingress);
    for (const app of ["mcp-sankhya", "mcp-sankhya-admin", "mcp-sankhya-migrate"]) {
      expect(from).toContain(app);
    }
    // The data plane may reach the ERP CIDR and nothing else outside the cluster.
    const mcp = nps.find((n) => n["metadata"].name === "mcp-sankhya")!;
    const blocks = JSON.stringify(mcp["spec"].egress).match(/"cidr":"[^"]+"/g) ?? [];
    expect(blocks.join()).toContain("192.0.2.");
    // The UI has no route to the ERP.
    const admin = nps.find((n) => n["metadata"].name === "mcp-sankhya-admin")!;
    expect(JSON.stringify(admin["spec"].egress)).not.toContain("192.0.2.10");
  });

  it("generates database Secrets without any hand-made credential, and a CA that holds no private key", () => {
    const ca = kind("Secret").find((s) => s["metadata"].name === "mcp-sankhya-postgres-ca")!;
    expect(Object.keys(ca["data"])).toEqual(["ca.crt"]);
    for (const s of kind("Secret")) {
      expect(s["metadata"].annotations?.["helm.sh/resource-policy"], s["metadata"].name).toBe(
        "keep",
      );
    }
    const urls = kind("Secret").filter((s) => (s["data"] ?? {})["DATABASE_URL"]);
    expect(urls.map((s) => s["metadata"].name).sort()).toEqual([
      "admin-db",
      "mcp-db",
      "migrate-db",
    ]);
    const logins: Record<string, string> = {
      "mcp-db": "mcp_app",
      "admin-db": "admin_app",
      "migrate-db": "mcp_migrator",
    };
    for (const s of urls) {
      const u = new URL(Buffer.from(s["data"].DATABASE_URL as string, "base64").toString());
      expect(decodeURIComponent(u.username)).toBe(logins[s["metadata"].name as string]);
      expect(u.searchParams.get("sslmode")).toBe("require");
    }
  });

  it("gives each process only its own database login and none of another's", () => {
    const envFrom = (n: string): string[] => {
      const dep = kind("Deployment").find((d) => d["metadata"].name === n)!;
      const refs: Doc[] = dep["spec"].template.spec.containers[0].envFrom;
      return refs.map((e) => String((e["secretRef"] ?? e["configMapRef"]).name));
    };
    expect(envFrom("mcp-sankhya")).toEqual(["mcp-config", "mcp-secrets", "mcp-db"]);
    expect(envFrom("mcp-sankhya-admin")).toEqual(["admin-config", "admin-secrets", "admin-db"]);
  });

  it("runs the hook Jobs with the admin image, in order, and never with a Deployment's login", () => {
    const jobs = kind("Job");
    const hook = (j: Doc): string => j["metadata"].annotations["helm.sh/hook"];
    const prov = jobs.find((j) => j["metadata"].name.endsWith("db-provision"))!;
    const rel = jobs.find((j) => j["metadata"].name.endsWith("release"))!;
    expect(Number(prov["metadata"].annotations["helm.sh/hook-weight"])).toBeLessThan(
      Number(rel["metadata"].annotations["helm.sh/hook-weight"]),
    );
    expect(hook(prov)).toContain("post-install");
    expect(hook(rel)).not.toContain("post-upgrade");
    for (const j of jobs) {
      const c = j["spec"].template.spec.containers[0];
      expect(c.image).toContain(D2);
      expect(c.image).not.toContain(D1);
      expect(j["spec"].template.spec.restartPolicy).toBe("Never");
    }
    expect(JSON.stringify(rel)).toContain("migrate-db");
    expect(JSON.stringify(rel)).not.toContain("mcp-db");
  });

  it("falls back to an external database without creating one", () => {
    const d = render([
      "--set",
      "postgresql.enabled=false",
      "--set",
      "database.external.host=pg.example.invalid",
      "--set",
      "networkPolicy.externalDatabase.cidr=192.0.2.50/32",
    ]);
    expect(d.filter((x) => x["kind"] === "StatefulSet")).toEqual([]);
    // The roles are provisioned by a DBA (deploy/db/README.md): no db-provision, but the schema still migrates.
    expect(d.filter((x) => x["kind"] === "Job").map((j) => j["metadata"].name)).toEqual([
      "mcp-sankhya-release",
    ]);
    expect(d.filter((x) => x["kind"] === "Secret")).toEqual([]);
    expect(JSON.stringify(d)).toContain("192.0.2.50/32");
  });

  it.each([
    ["wrong release name", [], { name: "mcp-other" }, /must be named mcp-sankhya/],
    ["wrong namespace", [], { ns: "other" }, /namespace must be mcp-sankhya/],
    [
      "all-zero digest",
      ["--set", `mcp.image.digest=sha256:${"0".repeat(64)}`],
      {},
      /all-zero placeholder/,
    ],
    ["empty digest", ["--set", "admin.image.digest="], {}, /sha256:<64 hex>/],
    [
      "http ERP",
      ["--set", "mcp.sankhyaBaseUrl=http://erp.example.invalid"],
      {},
      /must be an https/,
    ],
    ["missing ERP CIDR", ["--set", "networkPolicy.mcp.erp.cidr="], {}, /erp.cidr is required/],
    [
      "secret in extraConfig",
      ["--set", "mcp.extraConfig.SANKHYA_PASSWORD=x1"],
      {},
      /looks like a secret/,
    ],
    [
      "unknown value key",
      ["--set", "mcp.typo=1"],
      {},
      /(Additional property typo is not allowed|additional properties 'typo' not allowed)/,
    ],
    [
      "zero replicas",
      ["--set", "mcp.replicas=0"],
      {},
      /(greater than or equal to 1|minimum: got 0, want 1)/,
    ],
  ] as const)("refuses to render: %s", (_n, extra, opts, re) => {
    expect(renderError([...extra], { ...opts })).toMatch(re);
  });

  it("renders with real-looking digests too", () => {
    expect(() => render(["--set", `mcp.image.digest=${D1}`])).not.toThrow();
  });
});
