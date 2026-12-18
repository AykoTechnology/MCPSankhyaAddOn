/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-non-null-assertion --
   parsed YAML is untyped by nature; the assertions below are what pins its shape. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
// @ts-expect-error plain ESM script without types
import { checkLiveKeys } from "../../scripts/k8s/check-live-keys.mjs";
// @ts-expect-error plain ESM script without types
import { SECRETS } from "../../scripts/k8s/secret-keys.mjs";

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const raw = readFileSync(".github/workflows/deploy.yml", "utf8");
const wf: Doc = parse(raw);
const job: Doc = wf["jobs"].deploy;
const steps: Doc[] = job.steps;
const at = (needle: string): number => steps.findIndex((s) => JSON.stringify(s).includes(needle));
const image = readFileSync(".github/workflows/image.yml", "utf8");

describe("deploy workflow", () => {
  it("runs only by hand, only from main, behind the production environment", () => {
    expect(Object.keys(wf["on"])).toEqual(["workflow_dispatch"]);
    expect(raw).not.toContain("pull_request");
    expect(raw).not.toContain("workflow_run");
    expect(job["if"]).toBe("github.ref == 'refs/heads/main'");
    expect(job.environment).toBe("production");
    expect(wf["permissions"]).toEqual({ contents: "read" });
  });

  it("runs on the dedicated in-cluster runner scale set and never on a GitHub-hosted one", () => {
    expect(job["runs-on"]).toBe("ayko-ci-mcpsankhyaaddon-deploy");
    expect(raw).not.toMatch(/ubuntu-latest|windows|macos/);
    const values = readFileSync("deploy/arc/runner-scale-set.values.yaml", "utf8");
    expect(values).toMatch(/serviceAccountName:\s*ayko-ci-mcpsankhyaaddon-deploy-sa/);
    const code = values.replace(/\s#.*$/gm, "");
    expect(code).not.toMatch(/controllerServiceAccount/);
    expect(values).toMatch(/maxRunners:\s*1\b/);
  });

  it("never cancels a deploy halfway and never runs two at once", () => {
    expect(wf["concurrency"]["cancel-in-progress"]).toBe(false);
    expect(wf["concurrency"].group).toBe("deploy-mcp-sankhya");
  });

  it("never interpolates an input into a script: inputs reach the shell through env only", () => {
    for (const s of steps) {
      expect(String(s["run"] ?? ""), String(s["name"])).not.toContain("${{");
    }
    expect(raw).not.toMatch(/\$\{\{\s*github\.event\.(head_commit|pull_request|issue|comment)/);
  });

  it("validates both digests, and rejects equal ones, before anything else", () => {
    const i = at("sha256:[a-f0-9]{64}");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(i).toBeLessThan(at("cosign verify"));
    expect(steps[i]!["run"]).toMatch(/\[ "\$MCP_DIGEST" = "\$ADMIN_DIGEST" \]/);
  });

  it("verifies both signatures against image.yml of this repository before any cluster access", () => {
    const v = at("cosign verify");
    expect(v).toBeGreaterThan(-1);
    const run: string = steps[v]!["run"];
    expect(run.match(/cosign verify/g)).toHaveLength(2);
    expect(run).toContain("^https://github.com/AykoTechnology/MCPSankhyaAddOn/");
    expect(run).toContain("https://token.actions.githubusercontent.com");
    expect(run).toMatch(/mcp@\$MCP_DIGEST/);
    expect(run).toMatch(/admin@\$ADMIN_DIGEST/);
    expect(v).toBeLessThan(at("Cluster access"));
    expect(v).toBeLessThan(at("helm upgrade"));
    // The image workflow signs keyless, so the identity above is what it actually produces.
    expect(image).toContain("sigstore/cosign-installer");
  });

  it("refuses values that still hold REPLACE-* placeholders", () => {
    const i = at("REPLACE");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(i).toBeLessThan(at("helm upgrade"));
    expect(steps[i]!["run"]).toContain("exit 1");
  });

  it("deploys by digest only, passes the digests with --set, and never creates the namespace", () => {
    const run: string = steps[at("helm upgrade")]!["run"];
    expect(run).toContain("--set mcp.image.digest=");
    expect(run).toContain("--set admin.image.digest=");
    expect(raw).not.toContain("--create-namespace");
    expect(raw).not.toMatch(/--set[^\n]*(password|secret|token)/i);
    expect(raw).not.toMatch(/:latest\b|--set[^\n]*\.tag/);
    expect(raw).not.toMatch(
      /--atomic|--force|--reuse-values|--reset-values|helm (delete|uninstall)/,
    );
  });

  it("does not use --wait on a first install (the hooks run after the resources) but does on upgrades", () => {
    const run: string = steps[at("helm upgrade")]!["run"];
    expect(run).toMatch(/helm status/);
    expect(run).toMatch(/WAIT=\(--wait --timeout 10m\)/);
    expect(run).toContain("first install: no --wait");
    expect(steps[at("rollout status")]!["run"]).toContain("rollout status");
  });

  it("authenticates with the runner's own ServiceAccount, masks the token, and stores no credential", () => {
    const run: string = steps[at("Cluster access")]!["run"];
    expect(run).toContain("/var/run/secrets/kubernetes.io/serviceaccount");
    expect(run).toContain("::add-mask::");
    expect(raw).not.toMatch(/KUBECONFIG|kubeconfig|secrets\.[A-Z_]*(KUBE|TOKEN)/i);
    expect(raw).not.toMatch(/--kube-token\s+["']?[A-Za-z0-9]/);
    for (const s of steps) {
      if (String(s["uses"] ?? "").startsWith("actions/checkout")) {
        expect(s["with"]["persist-credentials"]).toBe(false);
      }
    }
  });

  it("checks key NAMES of the hand-made Secrets, never their values", () => {
    const run: string = steps[at("go-template")]!["run"];
    expect(run).toContain('{{range $k,$v := .data}}{{$k}}{{"\\n"}}{{end}}');
    expect(run).not.toMatch(/base64|\.data\.[A-Z]|--output=json|-o json|-o yaml/);
    expect(raw).not.toMatch(/get secret[^\n]*(-o|--output)[ =](json|yaml)/);
  });

  it("keeps image.yml free of cluster credentials: building and deploying stay separate", () => {
    expect(image).not.toMatch(/kubectl|helm upgrade|--kube-token|serviceaccount/i);
    expect(raw).not.toMatch(/docker\/build-push-action|docker\/login-action|cosign sign/);
  });
});

describe("deploy RBAC and namespace", () => {
  const docs = parseAllDocuments(readFileSync("deploy/arc/rbac.yaml", "utf8")).map(
    (d) => d.toJS() as Doc,
  );
  const role = docs.find((d) => d["kind"] === "Role")!;

  it("is a namespaced Role: no ClusterRole, no wildcard, no impersonation or escalation", () => {
    expect(docs.map((d) => d["kind"])).toEqual(["ServiceAccount", "Role", "RoleBinding"]);
    expect(JSON.stringify(docs)).not.toContain("ClusterRole");
    expect(role["metadata"].namespace).toBe("mcp-sankhya");
    for (const r of role["rules"]) {
      for (const list of [r.apiGroups, r.resources, r.verbs]) expect(list).not.toContain("*");
      expect(r.verbs).not.toEqual(expect.arrayContaining(["escalate"]));
      expect(r.verbs).not.toEqual(expect.arrayContaining(["bind"]));
      expect(r.verbs).not.toEqual(expect.arrayContaining(["impersonate"]));
      expect(r.resources).not.toContain("pods/exec");
      expect(r.resources).not.toContain("namespaces");
    }
  });

  it("binds exactly the runner ServiceAccount of the scale set and nobody else", () => {
    const rb = docs.find((d) => d["kind"] === "RoleBinding")!;
    expect(rb["subjects"]).toEqual([
      {
        kind: "ServiceAccount",
        name: "ayko-ci-mcpsankhyaaddon-deploy-sa",
        namespace: "arc-runners",
      },
    ]);
    expect(docs.find((d) => d["kind"] === "ServiceAccount")!["metadata"].namespace).toBe(
      "arc-runners",
    );
  });

  it("only reads pods, events and volumes claims; it never deletes a PVC or reaches into a pod", () => {
    for (const r of role["rules"]) {
      if (
        r.resources.some((x: string) => /^(pods|events|persistentvolumeclaims|replicasets)/.test(x))
      ) {
        expect(r.verbs.sort()).toEqual(["get", "list", "watch"]);
      }
    }
  });

  it("creates the namespace with Pod Security restricted, by an administrator and not by the runner", () => {
    const ns = parse(readFileSync("deploy/arc/namespace.yaml", "utf8")) as Doc;
    expect(ns["kind"]).toBe("Namespace");
    for (const k of ["enforce", "audit", "warn"]) {
      expect(ns["metadata"].labels[`pod-security.kubernetes.io/${k}`]).toBe("restricted");
    }
    expect(JSON.stringify(role)).not.toContain('"namespaces"');
  });
});

describe("check-live-keys", () => {
  const mcpKeys = SECRETS.mcp.required.filter((k: string) => k !== "DATABASE_URL");
  const adminKeys = SECRETS.admin.required.filter((k: string) => k !== "DATABASE_URL");

  it("accepts the keys of each hand-made Secret in chart mode", () => {
    expect(checkLiveKeys("mcp", mcpKeys)).toEqual([...mcpKeys].sort());
    expect(checkLiveKeys("admin", [...adminKeys, "ADMIN_GROUP_IDS"])).toContain("ADMIN_GROUP_IDS");
  });

  it("names a missing or unexpected key and refuses a DATABASE_URL (the release owns it)", () => {
    expect(() => checkLiveKeys("mcp", ["SANKHYA_USER"])).toThrow(/missing key AYKO_API_KEY/);
    expect(() => checkLiveKeys("mcp", [...mcpKeys, "DATABASE_URL"])).toThrow(
      /release generates it/,
    );
    expect(() => checkLiveKeys("mcp", [...mcpKeys, "ADMIN_OIDC_CLIENT_SECRET"])).toThrow(
      /unexpected key ADMIN_OIDC_CLIENT_SECRET/,
    );
    expect(() => checkLiveKeys("admin", adminKeys)).toThrow(/ADMIN_OIDS or ADMIN_GROUP_IDS/);
    expect(() => checkLiveKeys("migrate", [])).toThrow(/mcp or admin/);
  });

  it("is given names, never values: anything else is refused without being echoed", () => {
    let message = "";
    try {
      checkLiveKeys("mcp", ["SANKHYA_USER=hunter2"]);
    } catch (e) {
      message = String(e);
    }
    expect(message).toContain("not a list of key names");
    expect(message).not.toContain("hunter2");
  });
});
