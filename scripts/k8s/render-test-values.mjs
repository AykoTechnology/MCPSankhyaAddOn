// Renders the Helm values file of a test-stage install from environment variables.
//   ERP_BASE_URL=https://erp.app.ayko.local ... node scripts/k8s/render-test-values.mjs <output-file> [--force]
// The file holds NON-secret settings only (URLs, CIDRs, a tenant id, image digests): credentials live in
// the hand-made Secrets and never pass through here. The output must be OUTSIDE the repository (it
// carries your internal topology and the repository is public); it is created readable by you only.
// Every value is validated before anything is written, and printed as a JSON string, which is valid
// YAML, so a stray quote or newline in a value cannot add keys.
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,251}[a-z0-9])?$/;
const PATH = /^\/[A-Za-z0-9._~\-/]*$/;
const GROUP = /^[A-Za-z0-9._@:\-]{1,128}$/;
const STORAGE_CLASS = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

function need(env, name) {
  const v = (env[name] ?? "").trim();
  if (!v) throw new Error(`${name} is required.`);
  return v;
}

function httpsOrigin(name, value, { bare }) {
  let u;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL.`);
  }
  if (u.protocol !== "https:") throw new Error(`${name} must be https.`);
  if (u.username || u.password) throw new Error(`${name} must not carry credentials.`);
  if (u.search || u.hash) throw new Error(`${name} must not carry a query or fragment.`);
  if (bare && u.pathname !== "/") throw new Error(`${name} must be a bare origin (no path).`);
  return bare ? u.origin : value.replace(/\/+$/, "");
}

function cidr(name, value) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(value);
  if (!m || m.slice(1, 5).some((o) => Number(o) > 255) || Number(m[5]) > 32) {
    throw new Error(`${name} must be an IPv4 CIDR such as 10.0.0.10/32.`);
  }
  if (value.startsWith("0.0.0.0"))
    throw new Error(`${name} must not be 0.0.0.0/…: list the real address.`);
  return value;
}

function port(name, value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535)
    throw new Error(`${name} must be a port (1-65535).`);
  return n;
}

const q = (v) => JSON.stringify(v);

/** Pure: environment in, YAML text out. Throws a message that names the variable, never its value. */
export function renderTestValues(env) {
  const erpUrl = httpsOrigin("ERP_BASE_URL", need(env, "ERP_BASE_URL"), { bare: false });
  const erpCidr = cidr("ERP_PROXY_CIDR", need(env, "ERP_PROXY_CIDR"));
  const erpPort = port("ERP_PROXY_PORT", env["ERP_PROXY_PORT"]?.trim() || "443");
  const adminUrl = httpsOrigin("ADMIN_PUBLIC_URL", need(env, "ADMIN_PUBLIC_URL"), { bare: true });
  const tenant = need(env, "ENTRA_TENANT_ID");
  if (!GUID.test(tenant)) throw new Error("ENTRA_TENANT_ID must be a GUID.");
  const mcpDigest = need(env, "MCP_IMAGE_DIGEST");
  const adminDigest = need(env, "ADMIN_IMAGE_DIGEST");
  for (const [n, d] of [
    ["MCP_IMAGE_DIGEST", mcpDigest],
    ["ADMIN_IMAGE_DIGEST", adminDigest],
  ]) {
    if (!DIGEST.test(d))
      throw new Error(`${n} must be sha256:<64 hex>: images are pulled by digest.`);
  }
  if (mcpDigest === adminDigest)
    throw new Error("MCP_IMAGE_DIGEST and ADMIN_IMAGE_DIGEST must differ.");

  const caMap = (env["ERP_CA_CONFIGMAP"] ?? "").trim();
  if (caMap && !DNS_LABEL.test(caMap))
    throw new Error("ERP_CA_CONFIGMAP must be a Kubernetes object name.");

  const extra = [];
  for (const [name, key] of [
    ["ERP_LOGIN_PATH", "SANKHYA_LOGIN_PATH"],
    ["ERP_ADDON_PATH", "SANKHYA_ADDON_PATH"],
  ]) {
    const v = (env[name] ?? "").trim();
    if (!v) continue;
    if (!PATH.test(v))
      throw new Error(`${name} must be an absolute path such as /sankhya/mge/service.sbr.`);
    extra.push([key, v]);
  }

  const egress = [];
  for (const item of (env["GRAPH_EGRESS"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const [c, p] = item.split(":");
    egress.push([cidr("GRAPH_EGRESS", c ?? ""), p === undefined ? 443 : port("GRAPH_EGRESS", p)]);
  }

  const groups = (env["SECRET_OPERATORS_GROUPS"] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const g of groups)
    if (!GROUP.test(g)) throw new Error("SECRET_OPERATORS_GROUPS holds an invalid group name.");

  const storage = (env["STORAGE_CLASS"] ?? "").trim();
  if (storage && !STORAGE_CLASS.test(storage))
    throw new Error("STORAGE_CLASS must be a StorageClass name.");

  const lines = [
    "# Rendered by scripts/k8s/render-test-values.mjs. NON-secret settings only; keep this file outside the repository.",
    "mcp:",
    `  image: { digest: ${q(mcpDigest)} }`,
    `  sankhyaBaseUrl: ${q(erpUrl)}`,
  ];
  if (caMap) lines.push("  erpCa:", `    configMapName: ${q(caMap)}`);
  if (extra.length) {
    lines.push("  extraConfig:");
    for (const [k, v] of extra) lines.push(`    ${k}: ${q(v)}`);
  }
  lines.push(
    "admin:",
    `  image: { digest: ${q(adminDigest)} }`,
    `  publicUrl: ${q(adminUrl)}`,
    "  oidc:",
    `    issuer: ${q(`https://login.microsoftonline.com/${tenant.toLowerCase()}/v2.0`)}`,
    `    tenantId: ${q(tenant.toLowerCase())}`,
    "networkPolicy:",
    "  mcp:",
    `    erp: { cidr: ${q(erpCidr)}, port: ${erpPort} }`,
    "  admin:",
  );
  if (egress.length === 0) lines.push("    graphEgress: []");
  else {
    lines.push("    graphEgress:");
    for (const [c, p] of egress) lines.push(`      - { cidr: ${q(c)}, port: ${p} }`);
  }
  if (groups.length)
    lines.push("rbac:", "  secretOperators:", `    groups: [${groups.map(q).join(", ")}]`);
  if (storage) lines.push("postgresql:", "  persistence:", `    storageClassName: ${q(storage)}`);
  return `${lines.join("\n")}\n`;
}

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The output must not live inside the repository: it holds internal addresses and the repository is public. */
export function assertOutsideRepo(file) {
  const rel = relative(REPO, resolve(file));
  if (!rel.startsWith("..") && !isAbsolute(rel)) {
    throw new Error(
      "the output file must be OUTSIDE the repository (it carries your internal topology).",
    );
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const file = args.find((a) => !a.startsWith("--"));
  try {
    if (!file)
      throw new Error(
        "usage: render-test-values.mjs <output-file> [--force]   (settings come from environment variables)",
      );
    assertOutsideRepo(file);
    if (existsSync(file) && !force)
      throw new Error(`${file} exists; pass --force to overwrite it.`);
    const text = renderTestValues(process.env);
    mkdirSync(dirname(resolve(file)), { recursive: true, mode: 0o700 });
    writeFileSync(file, text, { mode: 0o600 });
    chmodSync(file, 0o600); // an overwritten file keeps its old mode otherwise
    console.log(`written: ${file} (mode 600). Review it, then run helm with -f ${file}.`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
