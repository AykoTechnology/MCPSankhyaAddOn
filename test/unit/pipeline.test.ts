/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-non-null-assertion --
   parsed YAML is untyped by nature; the assertions below are what pins its shape. */
import { mkdtempSync, readFileSync, writeFileSync, cpSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
// @ts-expect-error plain ESM script without types
import { setDigests } from "../../scripts/release/set-digests.mjs";

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const raw = readFileSync(".github/workflows/image.yml", "utf8");
const wf: Doc = parse(raw);
const steps = (job: string): Doc[] => wf["jobs"][job].steps;
const index = (job: string, needle: string): number =>
  steps(job).findIndex((s) => JSON.stringify(s).includes(needle));

describe("release pipeline", () => {
  it("checks out with a SHA-256 client and keeps no credential: actions/checkout cannot fetch this repository", () => {
    const deploy = readFileSync(".github/workflows/deploy.yml", "utf8");
    const code = (t: string): string => t.replace(/^\s*#.*$/gm, ""); // the comment explains why it is gone
    expect(code(raw)).not.toContain("actions/checkout");
    expect(code(deploy)).not.toContain("actions/checkout");
    const block = (text: string): string[] =>
      [
        ...text.matchAll(
          /- name: Check out \(SHA-256 repository\)[\s\S]*?git checkout --quiet --detach refs\/remotes\/origin\/checkout\n/g,
        ),
      ].map((m) => m[0]);
    const imageBlocks = block(raw);
    expect(imageBlocks).toHaveLength(3); // verify, image and release
    expect(block(deploy)).toHaveLength(1);
    // One implementation, copied: any drift between the copies is a bug.
    expect(new Set([...imageBlocks, ...block(deploy)]).size).toBe(1);
    const one = imageBlocks[0]!;
    expect(one).toContain("git init --quiet --object-format=sha256");
    expect(one).toContain("GH_TOKEN: ${{ github.token }}");
    expect(one).toContain("::add-mask::");
    // The token is read from the environment of the fetch only: never argv, never .git/config.
    expect(one).toContain("GIT_CONFIG_VALUE_0=");
    expect(one).not.toMatch(/git config|remote add origin "https:\/\/[^"]*@|-c "?http\./);
    expect(one).not.toContain("${{ secrets.");
  });

  it("pins the vulnerability scanner by commit: the tag it used to name did not exist and broke the job at setup", () => {
    expect(raw).toMatch(/aquasecurity\/trivy-action@[a-f0-9]{40}\b/);
    expect(raw).not.toMatch(/aquasecurity\/trivy-action@[0-9.]+(\s|$)/m);
  });

  it("installs helm in the verify job, so the chart is rendered by the tests and not skipped", () => {
    const names = steps("verify").map((s) => String(s["uses"] ?? ""));
    expect(names.some((u) => u.startsWith("azure/setup-helm"))).toBe(true);
    expect(index("verify", "azure/setup-helm")).toBeLessThan(index("verify", "vitest"));
    // One pinned Helm version everywhere: the error text and the hook behaviour differ between Helm 3 and 4.
    const pinned = (text: string): string[] =>
      [...text.matchAll(/azure\/setup-helm@v4\n\s+with: \{ version: (v[0-9.]+) \}/g)].map(
        (m) => m[1]!,
      );
    const deploy = readFileSync(".github/workflows/deploy.yml", "utf8");
    expect(pinned(raw)).toHaveLength(1);
    expect(pinned(deploy)).toEqual(pinned(raw));
  });

  it("is read-only by default and never uses pull_request_target", () => {
    expect(wf["permissions"]).toEqual({ contents: "read" });
    expect(raw).not.toContain("pull_request_target");
    for (const job of Object.values<Doc>(wf["jobs"])) {
      for (const s of job["steps"] as Doc[]) {
        if (String(s["uses"] ?? "").startsWith("actions/checkout")) {
          expect(s["with"]["persist-credentials"]).toBe(false);
        }
      }
    }
  });

  it("builds both images and pins the gate that decides whether anything is published", () => {
    expect(wf["jobs"].image.strategy.matrix.target).toEqual(["mcp", "admin"]);
    const gate = wf["jobs"].image.env.PUBLISH as string;
    expect(gate).toContain("github.event_name == 'push'");
    expect(gate).toContain("refs/heads/main");
    expect(gate).toContain("refs/tags/v");
    expect(gate).not.toContain("claude/");
    for (const s of steps("image")) {
      if (
        /login|push|sign|attest|metadata|sbom/i.test(String(s["uses"] ?? s["name"] ?? "")) &&
        !/Build \(local/.test(String(s["name"]))
      ) {
        if (s["id"] !== "name") expect(s["if"], JSON.stringify(s)).toBe("env.PUBLISH == 'true'");
      }
    }
  });

  it("scans and checks the user before anything is pushed, and fails on findings", () => {
    const scan = index("image", "trivy-action");
    const user = index("image", "65532:65532");
    const login = index("image", "docker/login-action");
    const push = index("image", 'id":"push');
    expect(scan).toBeGreaterThan(-1);
    expect(user).toBeGreaterThan(scan);
    expect(login).toBeGreaterThan(user);
    expect(push).toBeGreaterThan(login);
    const trivy = steps("image")[scan]!["with"];
    expect(trivy["exit-code"]).toBe("1");
    expect(trivy["severity"]).toBe("HIGH,CRITICAL");
  });

  it("signs by digest, never by tag, and attests provenance and an SBOM", () => {
    const sign = steps("image").find((s) => String(s["run"] ?? "").includes("cosign sign"))!;
    expect(sign["run"]).toContain("@${{ steps.push.outputs.digest }}");
    expect(sign["run"]).not.toMatch(/cosign sign[^\n]*:\$\{\{ ?steps\.meta/);
    expect(wf["jobs"].image.permissions["id-token"]).toBe("write");
    expect(JSON.stringify(steps("image"))).toMatch(/attest-build-provenance/);
    const push = steps("image").find((s) => s["id"] === "push")!["with"];
    expect(push["provenance"]).toBe("mode=max");
    expect(push["sbom"]).toBe(true);
    expect(JSON.stringify(steps("image"))).toContain("cyclonedx-json");
  });

  it("publishes no floating tag and only the images the manifests expect", () => {
    const code = raw.replace(/^\s*#.*$/gm, "");
    // `ubuntu-latest` is a runner label; what must not exist is a floating image tag.
    expect(code).not.toMatch(/type=raw|value=latest|:latest\b/);
    expect(raw).toContain("ghcr.io/${GITHUB_REPOSITORY,,}/${{ matrix.target }}");
    const kust = readFileSync("deploy/k8s/base/kustomization.yaml", "utf8");
    for (const t of ["mcp", "admin"]) {
      expect(kust).toContain(`ghcr.io/aykotechnology/mcpsankhyaaddon/${t}`);
    }
    expect(raw).not.toMatch(/\bprivileged\b|--insecure|docker\.sock/);
  });

  it("promotes only after an approval gate and hands over manifests, with no cluster credentials", () => {
    const job = wf["jobs"].release;
    expect(job.environment).toBe("production");
    expect(job.needs).toBe("image");
    expect(job["if"]).toContain("refs/heads/main");
    expect(job.permissions).toEqual({ contents: "read" });
    expect(raw).not.toMatch(/kubectl|KUBECONFIG|AZURE_CREDENTIALS/);
    expect(Object.keys(wf["jobs"].image.outputs).sort()).toEqual(["admin", "mcp"]);
  });

  it("only reads the built-in token, and no other secret", () => {
    const refs = [...raw.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]);
    expect(new Set(refs)).toEqual(new Set(["GITHUB_TOKEN"]));
  });

  it("keeps the Azure pipeline from pushing or signing anything", () => {
    const az = readFileSync("azure-pipelines.yml", "utf8");
    expect(az).not.toMatch(/docker (push|login)|cosign|containerRegistry/);
  });

  it("asks Renovate to pin the actions by digest", () => {
    const r = JSON.parse(readFileSync("renovate.json", "utf8")) as Doc;
    expect(r["extends"]).toContain("helpers:pinGitHubActionDigests");
  });
});

describe("release digests script", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const workdir = (): string => {
    const d = mkdtempSync(join(tmpdir(), "k8s-"));
    dirs.push(d);
    cpSync("deploy/k8s", d, { recursive: true });
    return d;
  };
  const h = (c: string): string => `sha256:${c.repeat(64)}`;

  it("writes both digests into both kustomizations and nothing else", () => {
    const d = workdir();
    const before = readFileSync(join(d, "base/mcp.yaml"), "utf8");
    setDigests(["--mcp", h("a"), "--admin", h("b"), "--dir", d]);
    const base = readFileSync(join(d, "base/kustomization.yaml"), "utf8");
    expect(base).toContain(h("a"));
    expect(base).toContain(h("b"));
    expect(readFileSync(join(d, "migrate/kustomization.yaml"), "utf8")).toContain(h("b"));
    expect(readFileSync(join(d, "base/mcp.yaml"), "utf8")).toBe(before);
  });

  it("refuses malformed, placeholder or missing digests without touching a file", () => {
    const d = workdir();
    const snap = readFileSync(join(d, "base/kustomization.yaml"), "utf8");
    for (const bad of ["sha256:abc", "latest", `sha256:${"A".repeat(64)}`, h("0")]) {
      expect(() => setDigests(["--mcp", bad, "--admin", h("b"), "--dir", d])).toThrow();
    }
    expect(() => setDigests(["--mcp", h("a"), "--dir", d])).toThrow();
    expect(() =>
      setDigests(["--mcp", h("a"), "--admin", h("b"), "--other", "x", "--dir", d]),
    ).toThrow();
    expect(readFileSync(join(d, "base/kustomization.yaml"), "utf8")).toBe(snap);
  });

  it("aborts atomically when one kustomization no longer lists an image", () => {
    const d = workdir();
    const migratePath = join(d, "migrate/kustomization.yaml");
    writeFileSync(migratePath, "resources: [job.yaml]\n");
    const snap = readFileSync(join(d, "base/kustomization.yaml"), "utf8");
    expect(() => setDigests(["--mcp", h("a"), "--admin", h("b"), "--dir", d])).toThrow(
      /no digest entry/,
    );
    expect(readFileSync(join(d, "base/kustomization.yaml"), "utf8")).toBe(snap);
  });
});
