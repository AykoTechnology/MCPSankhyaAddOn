// Checks an env file before it becomes a Kubernetes Secret. It prints key NAMES only, never a value.
//   node scripts/k8s/check-secret-env.mjs <mcp|admin|migrate> <file>
//   node scripts/k8s/check-secret-env.mjs --chart <mcp|admin> <file>   (Helm chart: the chart owns the database)
// then:
//   kubectl -n mcp-sankhya create secret generic <name> --from-env-file=<file> --dry-run=client -o yaml | kubectl apply -f -
// Keep the file outside the repository, readable only by you (chmod 600), and delete it afterwards.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { SECRETS } from "./secret-keys.mjs";

export function checkSecretEnv(target, file, { chart = false } = {}) {
  const base = SECRETS[target];
  if (!base) throw new Error(`target must be one of: ${Object.keys(SECRETS).join(", ")}`);
  // With the Helm chart the database logins are generated and kept by the release in Secrets of its own
  // (mcp-db, admin-db, migrate-db), so the hand-made Secrets must NOT carry a DATABASE_URL, and there is
  // no migrate-secrets at all.
  if (chart && target === "migrate") {
    throw new Error("with the chart there is no migrate-secrets: the release owns migrate-db");
  }
  const spec = chart
    ? { ...base, required: base.required.filter((k) => k !== "DATABASE_URL") }
    : base;
  const mode = statSync(file).mode & 0o777;
  if (process.platform !== "win32" && (mode & 0o077) !== 0) {
    throw new Error(
      `${file} is readable by group or others (mode ${mode.toString(8)}): chmod 600 it`,
    );
  }
  try {
    execFileSync("git", ["ls-files", "--error-unmatch", file], { stdio: "ignore" });
    throw new Error(`${file} is tracked by git: never version secrets`);
  } catch (e) {
    if (e instanceof Error && e.message.includes("tracked by git")) throw e;
  }
  const values = new Map();
  for (const [i, raw] of readFileSync(file, "utf8").split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    const key = eq > 0 ? line.slice(0, eq).trim() : "";
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new Error(`line ${i + 1}: not a KEY=value line`);
    if (values.has(key)) throw new Error(`line ${i + 1}: ${key} is set twice`);
    values.set(
      key,
      line
        .slice(eq + 1)
        .split(/\s+#/)[0]
        .trim()
        .replace(/^(["'])(.*)\1$/, "$2"),
    );
  }
  const allowed = new Set([...spec.required, ...spec.optional]);
  const problems = [];
  if (chart && values.has("DATABASE_URL")) {
    problems.push(
      "DATABASE_URL: not in the chart's Secrets, the release generates the database logins",
    );
    values.delete("DATABASE_URL");
  }
  for (const k of values.keys())
    if (!allowed.has(k))
      problems.push(`${k}: not a ${spec.secret} key (belongs to another process?)`);
  for (const k of spec.required) if (!values.get(k)) problems.push(`${k}: missing or empty`);
  for (const [k, v] of values) {
    if (/replace|changeme|example\.com|<.*>|^xxx/i.test(v))
      problems.push(`${k}: still a placeholder`);
  }
  const url = values.get("DATABASE_URL");
  if (url && !/^postgres(ql)?:\/\//.test(url)) problems.push("DATABASE_URL: not a postgres:// URL");
  if (url) {
    let user = "";
    try {
      user = decodeURIComponent(new URL(url).username);
    } catch {
      problems.push("DATABASE_URL: not a valid URL");
    }
    // One database login per process (src/db/access.ts): the wrong one is a privilege mix-up.
    if (user && user !== spec.dbUser) {
      problems.push(`DATABASE_URL: the user must be ${spec.dbUser} for ${spec.secret}`);
    }
  }
  if (url && !/sslmode=(require|verify-ca|verify-full)/.test(url)) {
    problems.push("DATABASE_URL: needs sslmode=require (or verify-ca / verify-full)");
  }
  if (target === "mcp" && (values.get("AUDIT_HMAC_KEY") ?? "").length < 32) {
    problems.push("AUDIT_HMAC_KEY: at least 32 characters");
  }
  if (target === "admin") {
    if (!values.get("ADMIN_OIDS") && !values.get("ADMIN_GROUP_IDS")) {
      problems.push("ADMIN_OIDS or ADMIN_GROUP_IDS: at least one is required");
    }
    const entra = ["ENTRA_TENANT_ID", "ENTRA_CLIENT_ID", "ENTRA_CLIENT_SECRET", "ENTRA_GROUP_IDS"];
    const set = entra.filter((k) => values.get(k));
    if (set.length !== 0 && set.length !== entra.length) {
      problems.push(`ENTRA_*: set all of ${entra.join(", ")} or none`);
    }
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return { secret: spec.secret, keys: [...values.keys()].sort() };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const chart = args[0] === "--chart";
  const [target, file] = chart ? args.slice(1) : args;
  try {
    if (!target || !file) {
      throw new Error("usage: check-secret-env.mjs [--chart] <mcp|admin|migrate> <file>");
    }
    const r = checkSecretEnv(target, file, { chart });
    console.log(`ok: ${r.secret} will hold ${r.keys.length} keys: ${r.keys.join(", ")}`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
