import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { renderTestValues } from "../../scripts/k8s/render-test-values.mjs";

const MCP = `sha256:${"a".repeat(64)}`;
const ADMIN = `sha256:${"b".repeat(64)}`;
const GOOD: Record<string, string> = {
  ERP_BASE_URL: "https://erp.app.ayko.local",
  ERP_PROXY_CIDR: "10.20.30.40/32",
  ADMIN_PUBLIC_URL: "https://mcp-admin.app.ayko.local",
  ENTRA_TENANT_ID: "11111111-2222-3333-4444-555555555555",
  MCP_IMAGE_DIGEST: MCP,
  ADMIN_IMAGE_DIGEST: ADMIN,
  ERP_CA_CONFIGMAP: "erp-ca",
};
const SCRIPT = "scripts/k8s/render-test-values.mjs";
const HELM = process.env["HELM_BIN"] ?? "helm";
const dir = mkdtempSync(join(tmpdir(), "values-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  // If the repository-path guard ever failed, the file would land here: never leave it behind.
  for (const f of ["values-teste.yaml", "deploy/helm/mcp-sankhya/values-teste.yaml"])
    rmSync(f, { force: true });
});

function helmOk(): boolean {
  try {
    execFileSync(HELM, ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("render-test-values", () => {
  it("renders the settings the chart needs, from environment variables", () => {
    const text = renderTestValues({
      ...GOOD,
      GRAPH_EGRESS: "10.1.1.1/32, 10.1.1.2/32:8443",
      SECRET_OPERATORS_GROUPS: "mcp-sankhya-secret-operators",
      STORAGE_CLASS: "fast-ssd",
      ERP_LOGIN_PATH: "/sankhya/mge/service.sbr",
    });
    expect(text).toContain('sankhyaBaseUrl: "https://erp.app.ayko.local"');
    expect(text).toContain('configMapName: "erp-ca"');
    expect(text).toContain(
      'issuer: "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0"',
    );
    expect(text).toContain('erp: { cidr: "10.20.30.40/32", port: 443 }');
    expect(text).toContain('{ cidr: "10.1.1.2/32", port: 8443 }');
    expect(text).toContain('SANKHYA_LOGIN_PATH: "/sankhya/mge/service.sbr"');
    expect(text).toContain('storageClassName: "fast-ssd"');
  });

  it.runIf(helmOk())("produces a file the chart accepts (its own validations pass)", () => {
    const file = join(dir, "ok.yaml");
    writeFileSync(file, renderTestValues({ ...GOOD, GRAPH_EGRESS: "10.1.1.1/32" }));
    const out = execFileSync(
      HELM,
      [
        "template",
        "mcp-sankhya",
        "deploy/helm/mcp-sankhya",
        "-n",
        "mcp-sankhya",
        "--kube-version",
        "1.34.0",
        "-f",
        file,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(out).toContain("SANKHYA_CA_FILE");
    expect(out).toContain(MCP);
    expect(out).toContain(ADMIN);
  });

  it("holds no credential: only URLs, CIDRs, a tenant id and digests", () => {
    const text = renderTestValues({ ...GOOD, GRAPH_EGRESS: "10.1.1.1/32" })
      .split("\n")
      .filter((l) => !l.startsWith("#"))
      .join("\n");
    expect(text).not.toMatch(/password|secret(?!Operators)|token|apiKey|clientSecret|PRIVATE KEY/i);
    expect(text).not.toMatch(/REPLACE/);
  });

  it("omits the optional blocks when their variables are not set", () => {
    const text = renderTestValues({ ...GOOD, ERP_CA_CONFIGMAP: "" });
    expect(text).not.toContain("erpCa");
    expect(text).not.toContain("rbac:");
    expect(text).not.toContain("storageClassName");
    expect(text).toContain("graphEgress: []");
  });

  describe("refuses bad input and names the variable, never the value", () => {
    const bad: [string, string][] = [
      ["ERP_BASE_URL", "http://erp.app.ayko.local"],
      ["ERP_BASE_URL", "https://svc:TOPSECRETPASS@erp.app.ayko.local"],
      ["ERP_BASE_URL", "not a url"],
      ["ERP_BASE_URL", "TOPSECRETPASS is not a url"],
      ["ERP_PROXY_CIDR", "10.20.30.40"],
      ["ERP_PROXY_CIDR", "300.1.1.1/32"],
      ["ERP_PROXY_CIDR", "0.0.0.0/0"],
      ["ERP_PROXY_PORT", "70000"],
      ["ADMIN_PUBLIC_URL", "http://mcp-admin.app.ayko.local"],
      ["ADMIN_PUBLIC_URL", "https://mcp-admin.app.ayko.local/ui"],
      ["ENTRA_TENANT_ID", "not-a-guid"],
      ["MCP_IMAGE_DIGEST", "ghcr.io/x/mcp:latest"],
      ["ADMIN_IMAGE_DIGEST", `sha256:${"b".repeat(63)}`],
      ["ERP_CA_CONFIGMAP", "Bad_Name"],
      ["ERP_LOGIN_PATH", "/a\nSANKHYA_USER: evil"],
      ["ERP_ADDON_PATH", "relative/path"],
      ["GRAPH_EGRESS", "10.1.1.1/32:99999"],
      ["GRAPH_EGRESS", "0.0.0.0/0"],
      ["SECRET_OPERATORS_GROUPS", 'ops", evil: "x'],
      ["STORAGE_CLASS", "Bad Class"],
    ];
    for (const [name, value] of bad) {
      it(`${name}=${JSON.stringify(value).slice(0, 30)}`, () => {
        let message = "";
        try {
          renderTestValues({ ...GOOD, [name]: value });
        } catch (e) {
          message = (e as Error).message;
        }
        expect(message).toContain(name);
        expect(message).not.toContain("TOPSECRETPASS");
      });
    }

    it("requires the mandatory variables and two different digests", () => {
      for (const name of [
        "ERP_BASE_URL",
        "ERP_PROXY_CIDR",
        "ADMIN_PUBLIC_URL",
        "ENTRA_TENANT_ID",
        "MCP_IMAGE_DIGEST",
        "ADMIN_IMAGE_DIGEST",
      ]) {
        expect(() => renderTestValues({ ...GOOD, [name]: "" }), name).toThrow(name);
      }
      expect(() => renderTestValues({ ...GOOD, ADMIN_IMAGE_DIGEST: MCP })).toThrow(/differ/);
    });

    it("cannot be made to add keys through a value (YAML injection)", () => {
      const text = renderTestValues({ ...GOOD, SECRET_OPERATORS_GROUPS: "g1,g2" });
      expect(text).not.toMatch(/evil/);
      expect(
        text
          .split("\n")
          .filter((l) => /^\S/.test(l) && !l.startsWith("#"))
          .sort(),
      ).toEqual(["admin:", "mcp:", "networkPolicy:", "rbac:"].sort());
    });
  });

  describe("the command", () => {
    const run = (args: string[], env: Record<string, string> = GOOD) =>
      spawnSync("node", [SCRIPT, ...args], {
        env: { PATH: process.env["PATH"] ?? "", ...env },
        encoding: "utf8",
      });

    it("writes the file readable by its owner only, and refuses to overwrite without --force", () => {
      const file = join(dir, "sub", "values.yaml");
      const first = run([file]);
      expect(first.status, first.stderr).toBe(0);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(run([file]).status).toBe(1);
      chmodSync(file, 0o644);
      expect(run([file, "--force"]).status).toBe(0);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(file, "utf8")).toContain("mcp-admin.app.ayko.local");
    });

    it("refuses an output path inside the repository (it is public)", () => {
      for (const target of ["values-teste.yaml", "deploy/helm/mcp-sankhya/values-teste.yaml"]) {
        const r = run([target]);
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(/OUTSIDE the repository/);
      }
    });

    it("exits non-zero and writes nothing when a value is invalid", () => {
      const file = join(dir, "never.yaml");
      const r = run([file], { ...GOOD, ERP_BASE_URL: "http://erp" });
      expect(r.status).toBe(1);
      expect(() => statSync(file)).toThrow();
    });
  });
});
