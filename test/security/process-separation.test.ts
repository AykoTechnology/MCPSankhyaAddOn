import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadAdminUiConfig } from "../../src/admin/ui/config.js";
import { loadConfig } from "../../src/config/env.js";
import { testConfig } from "../helpers.js";

const ROOT = resolve(import.meta.dirname, "../..");
const SRC = resolve(ROOT, "src");
const dockerfile = readFileSync(resolve(ROOT, "Dockerfile"), "utf8");

/** Every file reachable from `entry` through relative imports (the code a process can run). */
function reachable(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [resolve(SRC, entry)];
  while (stack.length > 0) {
    const file = stack.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    const runtime = source.replace(/^\s*(?:import|export)\s+type\b[^;]*;/gm, "");
    for (const m of runtime.matchAll(
      /(?:import|export)[^"']*?from\s+["'](\.[^"']+)["']|import\s+["'](\.[^"']+)["']|import\(["'](\.[^"']+)["']\)/g,
    )) {
      const target = resolve(dirname(file), (m[1] ?? m[2] ?? m[3] ?? "").replace(/\.js$/, ".ts"));
      if (existsSync(target)) stack.push(target);
    }
  }
  return seen;
}

const rel = (files: Set<string>): string[] => [...files].map((f) => f.slice(SRC.length + 1)).sort();

/** The paths the Dockerfile removes from one image, as source paths (dist/x.js -> x.ts, dir -> prefix). */
function pruned(image: "mcp" | "admin"): string[] {
  const out: string[] = [];
  for (const m of dockerfile.matchAll(/\/out\/(mcp|admin)\/dist\/([^\s\\]+)/g)) {
    if (m[1] !== image) continue;
    const path = m[2] as string;
    if (/^\//.test(path)) continue;
    // only paths on rm lines, not the cp lines
    const line = dockerfile.slice(0, m.index).split("\n").pop() ?? "";
    const stmt = dockerfile.slice(dockerfile.lastIndexOf("&&", m.index), m.index);
    if (!/rm\s/.test(line + stmt)) continue;
    out.push(path.replace(/\.js$/, ".ts"));
  }
  return out;
}

const within = (graph: string[], path: string): string[] =>
  graph.filter((f) => f === path || f.startsWith(`${path}/`));

describe("process separation: code", () => {
  it("keeps the data plane free of the UI, the CLI and the directory sync, so the image can drop them", () => {
    const graph = rel(new Set([...reachable("http.ts"), ...reachable("stdio.ts")]));
    for (const forbidden of ["admin/ui", "cli", "entra"]) {
      expect(within(graph, forbidden), forbidden).toEqual([]);
    }
    // ...and the Dockerfile really removes exactly those trees from the mcp image.
    expect(pruned("mcp").sort()).toEqual(["admin/ui", "cli", "entra"]);
  });

  it("keeps the UI free of the MCP transport, the Sankhya login and the data-plane configuration", () => {
    const graph = rel(new Set([...reachable("admin/ui/main.ts"), ...reachable("cli/admin.ts")]));
    for (const forbidden of [
      "http.ts",
      "stdio.ts",
      "app.ts",
      "server.ts",
      "sankhya/login.ts",
      "config/env.ts",
    ]) {
      expect(graph, forbidden).not.toContain(forbidden);
    }
    // the Dockerfile removes only what the UI and the CLI never load, and everything the graph rules out
    const removed = pruned("admin");
    expect(removed.sort()).toEqual(
      ["app.ts", "config", "http.ts", "sankhya/login.ts", "server.ts", "stdio.ts"].sort(),
    );
    for (const r of removed) expect(within(graph, r), r).toEqual([]);
  });

  it("runs the directory sync in the UI process and never in the data plane", () => {
    const ui = rel(reachable("admin/ui/main.ts"));
    expect(ui).toEqual(
      expect.arrayContaining(["entra/sync.ts", "entra/directory.ts", "entra/config.ts"]),
    );
    const dataPlane = readFileSync(resolve(SRC, "config/env.ts"), "utf8");
    expect(dataPlane).not.toMatch(/ENTRA_|entraShape/);
    expect(readFileSync(resolve(SRC, "app.ts"), "utf8")).not.toMatch(/EntraSync|GraphDirectory/);
    expect(readFileSync(resolve(SRC, "http.ts"), "utf8")).not.toMatch(/\.entra\b/);
  });

  it("reads each process's secrets only in that process's configuration", () => {
    const mcp = readFileSync(resolve(SRC, "config/env.ts"), "utf8");
    const admin = readFileSync(resolve(SRC, "admin/ui/config.ts"), "utf8");
    expect(mcp).not.toMatch(/\bADMIN_OIDC_|\bADMIN_OIDS\b|\bADMIN_GROUP_IDS\b|\bENTRA_/);
    expect(admin).not.toMatch(/\bSANKHYA_|\bAYKO_API_KEY\b/);
  });

  it("ignores the other process's variables even when they are present", () => {
    const env = {
      MCP_ENV: "dev",
      DATABASE_URL: "postgres://u:p@h/db",
      ADMIN_PUBLIC_URL: "http://127.0.0.1:8081",
      ADMIN_OIDC_ISSUER: "http://127.0.0.1:9",
      ADMIN_OIDC_CLIENT_ID: "c",
      ADMIN_OIDC_CLIENT_SECRET: "ui-only-secret-1234",
      ADMIN_OIDC_TENANT_ID: "22222222-2222-2222-2222-222222222222",
      ADMIN_OIDS: "11111111-1111-1111-1111-111111111111",
      ENTRA_TENANT_ID: "22222222-2222-2222-2222-222222222222",
      ENTRA_CLIENT_ID: "33333333-3333-3333-3333-333333333333",
      ENTRA_CLIENT_SECRET: "graph-only-secret-1234",
      ENTRA_GROUP_IDS: "44444444-4444-4444-4444-444444444444",
      SANKHYA_BASE_URL: "https://erp.example.test",
      SANKHYA_USER: "svc",
      SANKHYA_PASSWORD: "erp-only-password-1234",
      AYKO_API_KEY: "erp-only-api-key-1234",
    };
    const ui = loadAdminUiConfig(env);
    expect(JSON.stringify(ui)).not.toMatch(/erp-only/);
    expect(ui.entra?.clientSecret).toBe("graph-only-secret-1234");
    const mcp = JSON.stringify(loadConfig({ ...env, AUDIT_HMAC_KEY: "k".repeat(32) }));
    expect(mcp).not.toMatch(/ui-only-secret|graph-only-secret/);
  });
});

describe("process separation: images", () => {
  const stage = (name: string): string => {
    const parts = dockerfile.split(/^FROM /m).slice(1);
    const body = parts.find((p) => new RegExp(`\\sAS ${name}\\s*$`).test(p.split("\n")[0] ?? ""));
    expect(body, `stage ${name}`).toBeDefined();
    return body as string;
  };
  const instructions = (text: string): string[] =>
    text
      .replace(/\\\n/g, " ")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

  it("has one image per process and builds the data plane by default", () => {
    const names = [...dockerfile.matchAll(/^FROM .+ AS (\w+)\s*$/gm)].map((m) => m[1]);
    expect(names).toEqual(["build", "runtime", "admin", "mcp"]);
    expect(names.at(-1)).toBe("mcp");
  });

  it("pins base images by digest and runs distroless as a numeric non-root user", () => {
    const external = [...dockerfile.matchAll(/^FROM (\S+)/gm)]
      .map((m) => m[1] as string)
      .filter((image) => image !== "runtime");
    expect(external).toHaveLength(2);
    for (const image of external) expect(image, image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(stage("runtime")).toContain("gcr.io/distroless/nodejs22-debian12:nonroot@sha256:");
    expect(instructions(stage("runtime"))).toContain("USER 65532:65532");
  });

  it("gives each image its own port, probe and command", () => {
    const mcp = instructions(stage("mcp")).join("\n");
    const admin = instructions(stage("admin")).join("\n");
    expect(mcp).toContain("EXPOSE 8080");
    expect(mcp).toContain('CMD ["dist/http.js"]');
    expect(mcp).toContain('"MCP_PORT", "8080"]');
    expect(mcp).not.toMatch(/ADMIN_/);
    expect(admin).toContain("EXPOSE 8081");
    expect(admin).toContain('CMD ["dist/admin/ui/main.js"]');
    expect(admin).toContain('"ADMIN_PORT", "8081", "ADMIN_PUBLIC_URL"]');
    expect(admin).not.toMatch(/MCP_PORT|SANKHYA_/);
  });

  it("bakes no secret, no remote download and no whole-context copy into any image", () => {
    const all = instructions(dockerfile);
    for (const line of all.filter((l) => /^(ENV|ARG)\b/.test(l))) {
      expect(line, line).not.toMatch(/PASSWORD|SECRET|TOKEN|API_KEY|HMAC|DATABASE_URL|CREDENTIAL/i);
    }
    expect(all.filter((l) => /^ADD\b/.test(l))).toEqual([]);
    expect(all.filter((l) => /^COPY\b(?!.*--from)/.test(l) && /\s\.\s/.test(l))).toEqual([]);
    expect(all.join("\n")).not.toMatch(/curl|wget|--privileged|chmod\s+[0-7]*7/);
    expect(all.some((l) => /^USER\s+(root|0)\b/.test(l))).toBe(false);
  });

  it("keeps secrets and test material out of the build context", () => {
    const ignore = readFileSync(resolve(ROOT, ".dockerignore"), "utf8").split("\n");
    for (const needed of [".env", ".env.*", ".git", "evidence", "test", "node_modules", "*.pem"]) {
      expect(ignore, needed).toContain(needed);
    }
    expect(ignore).not.toContain("docker");
    expect(existsSync(resolve(ROOT, "docker/healthcheck.cjs"))).toBe(true);
  });
});

describe("process separation: local topology (deploy/compose.yaml)", () => {
  const compose = parse(readFileSync(resolve(ROOT, "deploy/compose.yaml"), "utf8"), {
    merge: true,
  }) as {
    services: Record<string, Record<string, unknown>>;
    networks: Record<string, Record<string, unknown>>;
  };

  it("runs the two processes as different services from different images and env files", () => {
    const { mcp, admin, migrate } = compose.services;
    expect((mcp?.["build"] as { target: string }).target).toBe("mcp");
    expect((admin?.["build"] as { target: string }).target).toBe("admin");
    expect((migrate?.["build"] as { target: string }).target).toBe("admin");
    expect(mcp?.["env_file"]).toBe("../.env.mcp");
    expect(admin?.["env_file"]).toBe("../.env.admin");
    expect(mcp?.["env_file"]).not.toBe(admin?.["env_file"]);
  });

  it("hardens every application container and publishes only on loopback", () => {
    for (const name of ["mcp", "admin", "migrate"]) {
      const svc = compose.services[name] as Record<string, unknown>;
      expect(svc["read_only"], name).toBe(true);
      expect(svc["cap_drop"], name).toEqual(["ALL"]);
      expect(svc["security_opt"], name).toContain("no-new-privileges:true");
    }
    for (const name of ["mcp", "admin"]) {
      for (const port of (compose.services[name] as { ports: string[] }).ports) {
        expect(port, name).toMatch(/^127\.0\.0\.1:/);
      }
    }
    expect(compose.services["migrate"]?.["ports"]).toBeUndefined();
  });

  it("keeps the database off the internet and holds no password in the file", () => {
    expect(compose.networks["data"]?.["internal"]).toBe(true);
    expect(compose.services["db"]?.["networks"]).toEqual(["data"]);
    const text = readFileSync(resolve(ROOT, "deploy/compose.yaml"), "utf8");
    const code = text
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"))
      .join("\n");
    expect(code).toMatch(/POSTGRES_PASSWORD: \$\{POSTGRES_PASSWORD:\?/);
    expect(code.replace(/\$\{[^}]*\}/g, "")).not.toMatch(/password[ \t]*[:=][ \t]*\S/i);
  });
});

describe("migrations at boot", () => {
  it("applies them in dev and only checks them elsewhere, unless told otherwise", () => {
    expect(testConfig({ MCP_ENV: "dev" }).autoMigrate).toBe(true);
    const uat = {
      MCP_ENV: "uat",
      DATABASE_URL: "postgres://u:p@h/db?sslmode=require",
      AUDIT_HMAC_KEY: "k".repeat(32),
    };
    expect(testConfig(uat).autoMigrate).toBe(false);
    expect(testConfig({ ...uat, MCP_AUTO_MIGRATE: "true" }).autoMigrate).toBe(true);
    expect(testConfig({ MCP_AUTO_MIGRATE: "false" }).autoMigrate).toBe(false);
    expect(() => testConfig({ MCP_AUTO_MIGRATE: "maybe" })).toThrow();
  });
});
