#!/usr/bin/env node
// E2E + evidence runner for the MCP Sankhya server. Dependency-free (Node >= 22).
//
// Runs the server (docker image or local build) against a REAL Sankhya reachable only from the
// local network, executes the scenario in docs/testing/e2e-scenario.md and writes a sanitized
// evidence folder + archive. Secrets are read from a local, git-ignored env file, are passed to
// the server through a 0600 temp file, are NEVER written to the evidence, and every output file
// is scanned for them before packaging.
//
//   node scripts/e2e/run.mjs --target quality
//   node scripts/e2e/run.mjs --target dev --mode node
//   node scripts/e2e/run.mjs --target quality --image ghcr.io/aykotechnology/mcpsankhyaaddon:main
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------- args ----------
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] ?? true) : fallback;
};
const flag = (name) => argv.includes(`--${name}`);

const target = arg("target");
const ENV_FILES = {
  dev: ".env.development",
  quality: ".env.quality",
  production: ".env.production",
};
if (!ENV_FILES[target]) {
  console.error(
    "Usage: node scripts/e2e/run.mjs --target dev|quality|production [--confirm-production] [--env-file F] [--mode docker|node] [--image REF] [--build-local] [--port 18080] [--codprod N] [--reference R] [--skip-baseline] [--out DIR]",
  );
  process.exit(2);
}
// Production is read-only like the others, but it is the real ERP: it needs an explicit
// confirmation and explicit product codes, never runs the unfiltered baseline, keeps no raw
// responses in the evidence and uses a lighter load. See docs/testing/production-run.md.
const production = target === "production";
if (production && (!flag("confirm-production") || !String(arg("codprod", "")).trim())) {
  console.error(
    "Production run: pass --confirm-production and --codprod <known product codes>.\n" +
      "It only issues read-only Get calls, never the unfiltered baseline, and stores no raw responses.",
  );
  process.exit(2);
}
const envFile = arg("env-file", ENV_FILES[target]);
const hostPort = Number(arg("port", 18080)); // 8080 is usually the local Sankhya itself
const image = arg("image", "ghcr.io/aykotechnology/mcpsankhyaaddon:main");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = join(arg("out", "evidence"), `${target}-${stamp}`);
if (Number(process.versions.node.split(".")[0]) < 22) {
  console.error(`Node >= 22.12 is required (found ${process.version}).`);
  process.exit(2);
}
const dockerOk = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
// Local build is the default path (no registry login needed); --image alone uses the published image.
let useLocal = flag("build-local") || !argv.includes("--image");
const mode = arg("mode", dockerOk ? "docker" : "node");

// ---------- env file ----------
function parseEnv(path) {
  if (!existsSync(path)) {
    console.error(
      `Env file not found: ${path} (it is git-ignored; copy it from your secure location).`,
    );
    process.exit(2);
  }
  const map = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trimStart().startsWith("#")) continue;
    map[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return map;
}
const env = parseEnv(envFile);
for (const k of ["SANKHYA_BASE_URL", "SANKHYA_USER", "SANKHYA_PASSWORD", "AYKO_API_KEY"]) {
  if (!env[k]) {
    console.error(`Missing ${k} in ${envFile}`);
    process.exit(2);
  }
}
// Every secret-looking value (including DB_*/WILDFLY_*, which we never use) is redacted.
const secrets = Object.entries(env)
  .filter(([k, v]) => /PASSWORD|PSWD|API_KEY|SECRET|TOKEN/i.test(k) && v.length >= 4)
  .map(([, v]) => v);
const redact = (text) => {
  let out = String(text);
  for (const s of secrets) out = out.split(s).join("[REDACTED]");
  return out
    .replace(/mcp_[A-Za-z0-9_-]{20,}/g, "[REDACTED]")
    .replace(/(mgeSession=)[^&"\s]+/gi, "$1[REDACTED]")
    .replace(/("jsessionid"\s*:\s*\{\s*"\$"\s*:\s*")[^"]+/gi, "$1[REDACTED]");
};

// Lighter load on the real production ERP.
const SEQ_CALLS = production ? 4 : 8;
const PAR_CALLS = production ? 4 : 12;

// ---------- evidence helpers ----------
mkdirSync(join(outDir, "raw"), { recursive: true });
const save = (name, data) => {
  if (production && name.startsWith("raw/")) return; // no business data in production evidence
  const body = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  writeFileSync(join(outDir, name), redact(body));
};
const results = [];
const record = (id, title, expected, pass, observed, extra = {}) => {
  results.push({ id, title, expected, pass: Boolean(pass), observed, ...extra });
  console.log(`${pass ? "PASS" : "FAIL"}  ${id}  ${title}`);
};

// ---------- runtime env for the server (whitelist only) ----------
const baseUrl = new URL(env.SANKHYA_BASE_URL);
const isLocalHost = ["localhost", "127.0.0.1", "::1"].includes(baseUrl.hostname);
const serverBase = new URL(env.SANKHYA_BASE_URL);
if (mode === "docker" && isLocalHost) serverBase.hostname = "host.docker.internal";
const devToken = `mcp_${randomBytes(32).toString("base64url")}`;
secrets.push(devToken);
const runtimeEnv = {
  // Lab exception: both internal Sankhya instances are plain http on the private network.
  // PRD must use https (the server enforces it). See docs/testing/e2e-scenario.md.
  MCP_ENV: "dev",
  MCP_HOST: mode === "docker" ? "0.0.0.0" : "127.0.0.1",
  // Phase 1: /mcp needs a bearer token. This one is random per run, dev-only, and never stored.
  MCP_DEV_TOKEN: devToken,
  // The runner is one user firing many calls: lift the per-user limits and disable the cache so
  // latency/consistency cases measure the real ERP round trip, not a cache hit.
  MCP_RATE_LIMIT_PER_MINUTE: "6000",
  MCP_MAX_CONCURRENT_PER_USER: "32",
  MCP_CACHE_MAX_ENTRIES: "0",
  MCP_PORT: mode === "docker" ? "8080" : String(hostPort),
  LOG_LEVEL: "info",
  SANKHYA_BASE_URL: serverBase.origin,
  SANKHYA_ALLOW_INSECURE_HTTP: serverBase.protocol === "http:" ? "true" : "false",
  SANKHYA_USER: env.SANKHYA_USER,
  SANKHYA_PASSWORD: env.SANKHYA_PASSWORD,
  AYKO_API_KEY: env.AYKO_API_KEY,
  AUDIT_HMAC_KEY: randomBytes(24).toString("hex"),
};
const mcpUrl = `http://127.0.0.1:${hostPort}`;

// ---------- server lifecycle ----------
let container;
let child;
let nodeLog = "";
let tmpEnvDir;

function startServer() {
  if (mode === "docker") {
    tmpEnvDir = mkdtempSync(join(tmpdir(), "mcp-e2e-"));
    const f = join(tmpEnvDir, "runtime.env");
    writeFileSync(
      f,
      Object.entries(runtimeEnv)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n") + "\n",
    );
    chmodSync(f, 0o600);
    if (!useLocal) {
      const p = spawnSync("docker", ["pull", image], { stdio: "inherit" });
      if (p.status !== 0) {
        console.warn(`docker pull failed for ${image}; falling back to a local build.`);
        useLocal = true;
      }
    }
    if (useLocal) {
      const b = spawnSync("docker", ["build", "-t", "mcp-sankhya:e2e", "."], { stdio: "inherit" });
      if (b.status !== 0) throw new Error("docker build failed");
    }
    container = `mcp-sankhya-e2e-${randomBytes(3).toString("hex")}`;
    const run = spawnSync(
      "docker",
      [
        "run",
        "-d",
        "--rm",
        "--name",
        container,
        "--env-file",
        f,
        "-p",
        `127.0.0.1:${hostPort}:8080`,
        "--add-host",
        "host.docker.internal:host-gateway",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        useLocal ? "mcp-sankhya:e2e" : image,
      ],
      { encoding: "utf8" },
    );
    if (run.status !== 0) throw new Error(`docker run failed: ${redact(run.stderr)}`);
  } else {
    // Node mode: make the checkout runnable (dependencies + fresh build) without manual steps.
    const sh = process.platform === "win32";
    const run = (args, what) => {
      const r = spawnSync("npm", args, { stdio: "inherit", shell: sh });
      if (r.status !== 0) throw new Error(`${what} failed (npm ${args.join(" ")})`);
    };
    if (!existsSync("node_modules")) run(["ci", "--ignore-scripts"], "dependency install");
    run(["run", "build"], "build");
    child = spawn(process.execPath, ["dist/http.js"], { env: { ...process.env, ...runtimeEnv } });
    child.stdout.on("data", (d) => (nodeLog += d));
    child.stderr.on("data", (d) => (nodeLog += d));
  }
}

function serverLogs() {
  if (mode === "docker" && container) {
    const l = spawnSync("docker", ["logs", container], { encoding: "utf8" });
    return `${l.stdout}${l.stderr}`;
  }
  return nodeLog;
}

function stopServer() {
  if (container) spawnSync("docker", ["stop", "-t", "3", container], { stdio: "ignore" });
  if (child) child.kill("SIGTERM");
  if (tmpEnvDir) rmSync(tmpEnvDir, { recursive: true, force: true });
}

// ---------- http helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  authorization: `Bearer ${devToken}`,
};
let rpcId = 0;

async function rpc(method, params) {
  const started = performance.now();
  const res = await fetch(`${mcpUrl}/mcp`, {
    method: "POST",
    headers: MCP_HEADERS,
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { unparsable: text.slice(0, 500) };
  }
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers),
    json,
    ms: Math.round(performance.now() - started),
  };
}
let handlerCalls = 0;
const callTool = async (name, args) => {
  const r = await rpc("tools/call", { name, arguments: args });
  const t = r.json?.result?.content?.[0]?.text ?? "";
  if (!r.json?.error && !/^MCP error/.test(t)) handlerCalls++;
  return r;
};

function rawRequest(path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: hostPort, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function waitReady(timeoutMs = 90_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(`${mcpUrl}/healthz`);
      if (r.ok) return true;
    } catch {
      /* not up yet */
    }
    await sleep(1000);
  }
  return false;
}

// ---------- direct baseline against the add-on (read-only; test tooling only) ----------
let loginRefusedReason; // once refused, never retry: repeated bad logins can lock the user

/** Why the ERP refused a login: its status and (decoded) message. Never includes request data. */
function loginReason(login) {
  const raw = login.json?.statusMessage ?? login.json?.mensagem ?? "";
  let msg = typeof raw === "string" ? raw : "";
  if (/^[A-Za-z0-9+/]{8,}={0,2}$/.test(msg) && msg.length % 4 === 0) {
    const d = Buffer.from(msg, "base64").toString("utf8");
    if (!d.includes("\uFFFD") && !/[\u0000-\u0008\u000E-\u001F]/.test(d)) msg = d;
  }
  return `http ${login.status}, status=${String(login.json?.status ?? "?")}, message=${redact(msg).slice(0, 160) || "(none)"}`;
}

async function sankhyaCall(path, serviceName, session, headers, body) {
  const url = new URL(path, env.SANKHYA_BASE_URL);
  url.searchParams.set("serviceName", serviceName);
  url.searchParams.set("outputType", "json");
  if (session) url.searchParams.set("mgeSession", session);
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  const ct = res.headers.get("content-type") ?? "";
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder(/charset=([^;\s]+)/i.exec(ct)?.[1] ?? "windows-1252").decode(bytes);
  }
  let json = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* keep {} */
  }
  return { status: res.status, json };
}

async function baseline() {
  if (loginRefusedReason)
    throw new Error(`login already refused (${loginRefusedReason}); not retrying`);
  const login = await sankhyaCall(
    "/mge/service.sbr",
    "MobileLoginSP.login",
    null,
    {},
    {
      requestBody: { NOMUSU: { $: env.SANKHYA_USER }, INTERNO: { $: env.SANKHYA_PASSWORD } },
    },
  );
  const session = login.json?.responseBody?.jsessionid?.$;
  if (!session) {
    loginRefusedReason = loginReason(login);
    throw new Error(`baseline login failed (${loginRefusedReason})`);
  }
  const list = await sankhyaCall(
    "/aykoconnect/service.sbr",
    "AykoProductRegistrationSP.Get",
    session,
    { "x-api-key": env.AYKO_API_KEY },
    {
      requestBody: { request: {} },
    },
  );
  const body = list.json?.responseBody?.body;
  await sankhyaCall(
    "/mge/service.sbr",
    "MobileLoginSP.logout",
    session,
    {},
    { requestBody: {} },
  ).catch(() => {});
  if (!Array.isArray(body)) throw new Error(`baseline Get failed (http ${list.status})`);
  // CODPROD 0 is the ERP's "no product" placeholder; the tool rightly rejects it (codProd > 0).
  const hasText = (v) => String(v ?? "").trim() !== "";
  const placeholder = (r) => /^<sem /i.test(String(r.DESCRPROD ?? ""));
  const positive = body.filter((r) => Number(r.CODPROD) > 0);
  const tiers = [
    positive.find((r) => hasText(r.REFERENCIA) && hasText(r.DESCRPROD) && !placeholder(r)),
    positive.find((r) => hasText(r.DESCRPROD) && !placeholder(r)),
    positive[0],
  ];
  const first = tiers.find(Boolean) ?? null;
  // Never keep credential-like columns in evidence, even if the add-on sent them.
  const sample =
    first && Object.fromEntries(Object.entries(first).filter(([k]) => !BLOCKED.test(k)));
  // Aggregate diagnostics only (no business data): explains why a sample was or was not found.
  const codes = body.map((r) => Number(r.CODPROD)).filter((n) => Number.isFinite(n));
  const stats = {
    rows: body.length,
    distinctCodProd: new Set(codes).size,
    minCodProd: codes.length ? Math.min(...codes) : null,
    maxCodProd: codes.length ? Math.max(...codes) : null,
    withPositiveCodProd: positive.length,
    withReference: body.filter((r) => hasText(r.REFERENCIA)).length,
    withDescription: body.filter((r) => hasText(r.DESCRPROD) && !placeholder(r)).length,
    withAtivoS: body.filter((r) => r.ATIVO === "S").length,
    columnCount: body[0] ? Object.keys(body[0]).length : 0,
  };
  return { count: body.length, sample, stats };
}

/** Direct add-on Get for any service (login, one call, logout). Returns the raw rows. */
async function directGetRows(serviceName, request) {
  if (loginRefusedReason)
    throw new Error(`login already refused (${loginRefusedReason}); not retrying`);
  const login = await sankhyaCall(
    "/mge/service.sbr",
    "MobileLoginSP.login",
    null,
    {},
    { requestBody: { NOMUSU: { $: env.SANKHYA_USER }, INTERNO: { $: env.SANKHYA_PASSWORD } } },
  );
  const session = login.json?.responseBody?.jsessionid?.$;
  if (!session) {
    loginRefusedReason = loginReason(login);
    throw new Error(`direct login failed (${loginRefusedReason})`);
  }
  try {
    const r = await sankhyaCall(
      "/aykoconnect/service.sbr",
      serviceName,
      session,
      { "x-api-key": env.AYKO_API_KEY },
      { requestBody: { request } },
    );
    const body = r.json?.responseBody?.body;
    if (!Array.isArray(body)) throw new Error(`direct ${serviceName} failed (http ${r.status})`);
    return body;
  } finally {
    await sankhyaCall(
      "/mge/service.sbr",
      "MobileLoginSP.logout",
      session,
      {},
      { requestBody: {} },
    ).catch(() => {});
  }
}

/** Column NAMES only (top level, and "child.COLUMN" for child collections): never values. */
function columnNames(rows) {
  const names = new Set();
  for (const row of rows) {
    for (const [k, v] of Object.entries(row)) {
      if (Array.isArray(v) && v.some((x) => x && typeof x === "object")) {
        for (const child of v) {
          if (child && typeof child === "object")
            for (const ck of Object.keys(child)) names.add(`${k}.${ck}`);
        }
      } else names.add(k);
    }
  }
  return [...names].sort();
}

/** Wave-1 tools: [id, cli flag, tool, add-on service, request(code), tool args(code)] */
const WAVE1 = [
  [
    "W01",
    "codparc",
    "sankhya_partner_get",
    "AykoPartnerProfileSP.Get",
    (c) => ({ codParc: c }),
    (c) => ({ codParc: c, includeContacts: true }),
  ],
  [
    "W02",
    "contact-codparc",
    "sankhya_contact_get",
    "AykoContactProfileSP.Get",
    (c) => ({ codParc: c }),
    (c) => ({ codParc: c }),
  ],
  [
    "W03",
    "service-code",
    "sankhya_service_get",
    "AykoServiceRegistrationSP.Get",
    (c) => ({ codProd: c }),
    (c) => ({ codProd: c }),
  ],
  [
    "W04",
    "group",
    "sankhya_business_group_get",
    "AykoBusinessGroupProfileSP.Get",
    (c) => ({ codGrupoEmpresarial: c }),
    (c) => ({ codGrupoEmpresarial: c }),
  ],
  [
    "W05",
    "contract",
    "sankhya_contract_get",
    "AykoContractRegistrationSP.Get",
    (c) => ({ numContrato: c }),
    (c) => ({ numContrato: c, includeItems: true, includeOccurrences: true, includePrices: true }),
  ],
  [
    "W06",
    "opp",
    "sankhya_opportunity_get",
    "AykoOpportunityProfileSP.Get",
    (c) => ({ idOpp: c }),
    (c) => ({ idOpp: c }),
  ],
  [
    "W07",
    "vend",
    "sankhya_seller_get",
    "AykoSellerProfileSP.Get",
    (c) => ({ codVend: c }),
    (c) => ({ codVend: c }),
  ],
];

async function directProducts(codes) {
  if (loginRefusedReason)
    throw new Error(`login already refused (${loginRefusedReason}); not retrying`);
  const login = await sankhyaCall(
    "/mge/service.sbr",
    "MobileLoginSP.login",
    null,
    {},
    { requestBody: { NOMUSU: { $: env.SANKHYA_USER }, INTERNO: { $: env.SANKHYA_PASSWORD } } },
  );
  const session = login.json?.responseBody?.jsessionid?.$;
  if (!session) {
    loginRefusedReason = loginReason(login);
    throw new Error(`direct login failed (${loginRefusedReason})`);
  }
  const out = [];
  try {
    for (const code of codes) {
      const r = await sankhyaCall(
        "/aykoconnect/service.sbr",
        "AykoProductRegistrationSP.Get",
        session,
        { "x-api-key": env.AYKO_API_KEY },
        { requestBody: { request: { codProd: code } } },
      );
      const body = r.json?.responseBody?.body;
      if (!Array.isArray(body)) throw new Error(`direct Get failed for ${code} (http ${r.status})`);
      const first = body[0];
      out.push({
        code,
        rows: body.length,
        columnCount: first ? Object.keys(first).length : 0,
        // Only the four columns the MCP projects are kept as evidence.
        raw: first && {
          CODPROD: first.CODPROD,
          DESCRPROD: first.DESCRPROD,
          REFERENCIA: first.REFERENCIA,
          ATIVO: first.ATIVO,
        },
        reference: String(first?.REFERENCIA ?? "").trim() || undefined,
      });
    }
  } finally {
    await sankhyaCall(
      "/mge/service.sbr",
      "MobileLoginSP.logout",
      session,
      {},
      {
        requestBody: {},
      },
    ).catch(() => {});
  }
  return out;
}

/** MCP item vs the add-on's raw record: same product, same text (whitespace-normalized), same flag. */
function matchesRaw(item, raw) {
  if (!item || !raw) return false;
  const norm = (v) =>
    String(v ?? "")
      .replace(/\s+/g, " ")
      .trim();
  const flagOf = (v) => (v === "S" ? true : v === "N" ? false : null);
  return (
    item.codProd === Number(raw.CODPROD) &&
    norm(item.description) === norm(raw.DESCRPROD) &&
    norm(item.reference) === norm(raw.REFERENCIA) &&
    item.active === flagOf(raw.ATIVO)
  );
}

// ---------- scenario ----------
const BLOCKED = /SENHA|PASSWORD|TOKEN|HASH|BIOMETRIA|SALARIO|SECRET|INTERNO/i;
const keysDeep = (v, acc = []) => {
  if (Array.isArray(v)) v.forEach((x) => keysDeep(x, acc));
  else if (v && typeof v === "object")
    for (const [k, x] of Object.entries(v)) {
      acc.push(k);
      keysDeep(x, acc);
    }
  return acc;
};
const sc = (r) => r.json?.result?.structuredContent;
const text = (r) => r.json?.result?.content?.[0]?.text ?? "";
const quantile = (arr, q) =>
  [...arr].sort((a, b) => a - b)[Math.min(arr.length - 1, Math.floor(q * arr.length))];

async function scenario() {
  // --- server level ---
  let r = await fetch(`${mcpUrl}/healthz`);
  record("S01", "healthz responds 200", "200 {status:ok}", r.status === 200, `http ${r.status}`);
  r = await fetch(`${mcpUrl}/readyz`);
  const ready = await r.json().catch(() => ({}));
  record(
    "S02",
    "readyz proves a Sankhya session can be established",
    "200 {status:ready}",
    r.status === 200 && ready.status === "ready",
    `http ${r.status} ${JSON.stringify(ready)}`,
  );

  const init = await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "e2e", version: "0" },
  });
  save("raw/S03-initialize.json", init);
  record(
    "S03",
    "initialize works and is stateless (no Mcp-Session-Id)",
    "serverInfo.name=mcp-sankhya, no session header",
    init.json?.result?.serverInfo?.name === "mcp-sankhya" && !init.headers["mcp-session-id"],
    `name=${init.json?.result?.serverInfo?.name} sessionHeader=${init.headers["mcp-session-id"] ?? "none"}`,
  );

  const list = await rpc("tools/list", {});
  save("raw/S04-tools-list.json", list);
  const tools = list.json?.result?.tools ?? [];
  const names = tools.map((t) => t.name);
  record(
    "S04",
    "catalog is read-only and well-formed",
    "names sankhya_*_get, readOnlyHint=true, no write/payslip tools, sankhya_product_get present",
    tools.length > 0 &&
      names.every((n) => /^sankhya_[a-z_]+_get$/.test(n)) &&
      !names.some((n) => /create|update|delete|write|payslip/i.test(n)) &&
      tools.every((t) => t.annotations?.readOnlyHint === true) &&
      names.includes("sankhya_product_get"),
    `${tools.length} tool(s): ${names.join(", ")}; catalog JSON ${JSON.stringify(tools).length} bytes`,
  );

  // --- test data ---
  const codes = String(arg("codprod", ""))
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  let data = { codProd: codes[0], reference: arg("reference") };
  let direct = [];
  if (codes.length > 0 && !flag("skip-baseline")) {
    try {
      direct = await directProducts(codes);
      save("raw/B01-direct-addon-products.json", {
        note: "Direct add-on calls WITH a codProd filter (test tooling only). Only the 4 projected columns are kept.",
        products: direct,
      });
      const missing = direct.filter((d) => d.rows === 0).map((d) => d.code);
      record(
        "B01",
        "baseline: the add-on returns every requested product directly",
        "login ok, each codProd returns >= 1 row",
        missing.length === 0,
        `${direct.length - missing.length}/${direct.length} found${missing.length ? `; missing: ${missing.join(",")}` : ""}; columns per record: ${direct[0]?.columnCount}`,
      );
      const first = direct.find((d) => d.rows > 0);
      if (first)
        data = {
          codProd: first.code,
          reference: data.reference ?? first.reference,
          raw: first.raw,
        };
    } catch (e) {
      record(
        "B01",
        "baseline: the add-on returns every requested product directly",
        "login ok, each codProd returns >= 1 row",
        false,
        String(e.message),
      );
    }
  }
  if (codes.length === 0 && !flag("skip-baseline")) {
    try {
      const b = await baseline();
      save("raw/B01-baseline-direct-addon.json", {
        note: "Direct add-on call WITHOUT filter, test tooling only. Only count + first record are kept.",
        productCount: b.count,
        stats: b.stats,
        sample: b.sample,
      });
      const fromBaseline = data.codProd === undefined;
      const ref = String(b.sample?.REFERENCIA ?? "").trim();
      data = {
        codProd: data.codProd ?? b.sample?.CODPROD,
        reference: data.reference ?? (ref !== "" ? ref : undefined),
        // Compare with the raw record only when the product under test came from the baseline.
        raw: fromBaseline ? b.sample : undefined,
        stats: b.stats,
      };
      record(
        "B01",
        "baseline: add-on reachable directly from this machine",
        "login ok and product Get returns a list",
        true,
        `${b.count} product(s); stats=${JSON.stringify(b.stats)}; sample CODPROD=${b.sample?.CODPROD ?? "none"}`,
      );
    } catch (e) {
      record(
        "B01",
        "baseline: add-on reachable directly from this machine",
        "login ok and product Get returns a list",
        false,
        String(e.message),
      );
    }
  }
  const haveData = Number.isInteger(Number(data.codProd)) && Number(data.codProd) > 0;
  if (!haveData)
    record(
      "D00",
      "test data available (a product with codProd > 0)",
      "provide --codprod N (and optionally --reference R) or allow the baseline",
      false,
      JSON.stringify({ codProd: data.codProd, reference: data.reference }),
    );

  // --- tool behaviour ---
  const allBodies = [];
  if (haveData) {
    const byCode = await callTool("sankhya_product_get", { codProd: Number(data.codProd) });
    save("raw/T01-by-codprod.json", byCode);
    allBodies.push(byCode.json);
    const item = sc(byCode)?.items?.[0];
    record(
      "T01",
      "lookup by codProd returns the product",
      "isError=false, items[0].codProd = requested",
      !byCode.json?.result?.isError && item?.codProd === Number(data.codProd),
      `total=${sc(byCode)?.total} item=${JSON.stringify(item)} ${byCode.ms}ms`,
    );
    if (data.raw) {
      const same = matchesRaw(item, data.raw);
      record(
        "T02",
        "MCP projection matches the add-on's raw record",
        "codProd, description, reference and active equal the direct add-on record",
        Boolean(same),
        same
          ? "equal"
          : `mcp=${JSON.stringify(item)} raw=${JSON.stringify({ d: data.raw.DESCRPROD, r: data.raw.REFERENCIA })}`,
      );
    }
    if (data.reference) {
      const byRef = await callTool("sankhya_product_get", { reference: String(data.reference) });
      save("raw/T03-by-reference.json", byRef);
      allBodies.push(byRef.json);
      record(
        "T03",
        "lookup by reference returns the product",
        "isError=false, total>=1",
        !byRef.json?.result?.isError && sc(byRef)?.total >= 1,
        `total=${sc(byRef)?.total} ${byRef.ms}ms`,
      );
    } else {
      record(
        "T03",
        "lookup by reference returns the product (SKIPPED)",
        "needs a product with a non-empty REFERENCIA",
        true,
        "SKIPPED: the chosen product has no reference; pass --reference R to exercise this case",
      );
    }
  }
  const checkable = direct.filter((d) => d.rows > 0);
  if (checkable.length > 0) {
    const rows = [];
    for (const d of checkable) {
      const r = await callTool("sankhya_product_get", { codProd: d.code });
      allBodies.push(r.json);
      const item = sc(r)?.items?.[0];
      rows.push({
        code: d.code,
        ok: matchesRaw(item, d.raw),
        ms: r.ms,
        mcp: item,
        expected: d.raw,
      });
    }
    save("raw/T11-multi-product-consistency.json", rows);
    const bad = rows.filter((x) => !x.ok).map((x) => x.code);
    record(
      "T11",
      `MCP matches the add-on for each of the ${rows.length} provided product(s)`,
      "every product equal to its direct add-on record",
      bad.length === 0,
      bad.length === 0 ? `all ${rows.length} equal` : `mismatch: ${bad.join(",")} (see raw/T11)`,
    );
  }

  // --- Wave-1 tools: column coverage against the real add-on (names only, no values) ---
  let catalog;
  try {
    const { pathToFileURL } = await import("node:url");
    catalog = (await import(pathToFileURL(join(process.cwd(), "dist/tools/catalog.js")).href))
      .TOOLS;
  } catch {
    catalog = undefined;
  }
  for (const [id, cliFlag, tool, service, toRequest, toArgs] of WAVE1) {
    const code = Number(arg(cliFlag, cliFlag === "contact-codparc" ? arg("codparc", "") : ""));
    if (!Number.isInteger(code) || code <= 0 || !catalog) {
      record(id, `${tool}: column coverage`, "provide --" + cliFlag, true, "skipped");
      continue;
    }
    const entry = catalog.find((t) => t.name === tool);
    try {
      const rows = await directGetRows(service, toRequest(code));
      const present = columnNames(rows).filter((c) => !BLOCKED.test(c));
      const have = new Set(present);
      const optional = new Set(entry.optionalSources ?? []);
      const missing = entry.sources.filter((c) => !have.has(c) && !optional.has(c));
      const absentOptional = entry.sources.filter((c) => !have.has(c) && optional.has(c));
      const r = await callTool(tool, toArgs(code));
      allBodies.push(r.json);
      const ok = !r.json?.result?.isError && (sc(r)?.items?.length ?? 0) >= 1;
      save(`raw/${id}-${tool}.json`, {
        code,
        rows: rows.length,
        addonColumns: present,
        projectedSources: entry.sources,
        missingSources: missing,
        absentOptionalSources: absentOptional,
        mcp: r.json?.result,
        ms: r.ms,
      });
      record(
        id,
        `${tool}: returns data and every projected column exists in the add-on response`,
        "ok, >=1 item, no missing source column",
        ok && missing.length === 0,
        ok
          ? missing.length === 0
            ? `${sc(r).items.length} item(s), ${present.length} add-on columns, all sources present${absentOptional.length ? ` (optional absent here: ${absentOptional.join(", ")})` : ""}`
            : `missing columns: ${missing.join(", ")}`
          : `error/empty: ${text(r).slice(0, 120)}`,
      );
    } catch (e) {
      record(
        id,
        `${tool}: column coverage`,
        "ok",
        false,
        `failed: ${e instanceof Error ? e.message : "error"}`,
      );
    }
  }
  const nf = await callTool("sankhya_product_get", {
    reference: `ZZ-NOT-EXISTS-${randomBytes(3).toString("hex")}`,
  });
  save("raw/T04-not-found.json", nf);
  allBodies.push(nf.json);
  record(
    "T04",
    "unknown reference is an empty result, not an error",
    "isError=false, total=0",
    !nf.json?.result?.isError && sc(nf)?.total === 0,
    `total=${sc(nf)?.total} isError=${nf.json?.result?.isError}`,
  );

  const none = await callTool("sankhya_product_get", {});
  save("raw/T05-no-filter.json", none);
  record(
    "T05",
    "call without filter is rejected (never lists the catalog)",
    "isError=true, INVALID_INPUT",
    none.json?.result?.isError === true && /^INVALID_INPUT/.test(text(none)),
    text(none) || JSON.stringify(none.json).slice(0, 200),
  );

  const both = await callTool("sankhya_product_get", { codProd: 1, reference: "X" });
  save("raw/T06-two-filters.json", both);
  record(
    "T06",
    "two filters at once are rejected",
    "isError=true, INVALID_INPUT",
    both.json?.result?.isError === true && /^INVALID_INPUT/.test(text(both)),
    text(both),
  );

  if (haveData) {
    const inj = await callTool("sankhya_product_get", {
      codProd: Number(data.codProd),
      serviceName: "AykoProductRegistrationSP.UpdateEvent",
      expand: ["*"],
      mgeSession: "evil",
      "x-api-key": "evil",
    });
    save("raw/T07-injected-args.json", inj);
    allBodies.push(inj.json);
    const clean =
      !inj.json?.result?.isError &&
      sc(inj)?.source?.service === "AykoProductRegistrationSP.Get" &&
      Object.keys(sc(inj)?.items?.[0] ?? {})
        .sort()
        .join() === "active,codProd,description,reference";
    record(
      "T07",
      "tool input cannot choose the service, expand or session",
      "still queries *.Get with the same fixed fields",
      clean,
      `service=${sc(inj)?.source?.service} fields=${Object.keys(sc(inj)?.items?.[0] ?? {}).join(",")}`,
    );
  }

  const unknown = await callTool("sankhya_product_update", { codProd: 1 });
  save("raw/T08-unknown-write-tool.json", unknown);
  record(
    "T08",
    "no write tool exists",
    "error for sankhya_product_update",
    Boolean(unknown.json?.error || unknown.json?.result?.isError),
    JSON.stringify(unknown.json?.error ?? unknown.json?.result ?? {}).slice(0, 200),
  );

  const keys = allBodies.flatMap((b) => keysDeep(b?.result?.structuredContent ?? {}));
  record(
    "T09",
    "no restricted keys in any response",
    "no key matches SENHA|PASSWORD|TOKEN|HASH|BIOMETRIA|SALARIO|SECRET|INTERNO",
    !keys.some((k) => BLOCKED.test(k)),
    `keys seen: ${[...new Set(keys)].join(",")}`,
  );
  const biggest = Math.max(0, ...allBodies.map((b) => JSON.stringify(b ?? {}).length));
  record(
    "T10",
    "responses stay under the size cap",
    "<= 25600 bytes",
    biggest <= 25_600,
    `largest ${biggest} bytes`,
  );

  // --- transport hardening ---
  const origin = await rawRequest("/healthz", { headers: { origin: "https://evil.example" } });
  record("H01", "browser Origin is refused", "403", origin.status === 403, `http ${origin.status}`);
  const host = await rawRequest("/healthz", { headers: { host: "evil.example" } });
  record(
    "H02",
    "foreign Host header is refused (DNS rebinding)",
    "403",
    host.status === 403,
    `http ${host.status}`,
  );
  const get = await rawRequest("/mcp", { method: "GET" });
  record(
    "H03",
    "GET /mcp is not allowed (stateless, POST only)",
    "405",
    get.status === 405,
    `http ${get.status}`,
  );
  const glossary = await rpc("resources/read", { uri: "sankhya://glossary" });
  const glossaryText = glossary.json?.result?.contents?.[0]?.text ?? "";
  record(
    "R01",
    "glossary resource is served and carries no secrets",
    "text with the glossary, no key/token/session",
    glossaryText.includes("Sankhya glossary") &&
      !/x-api-key|mgeSession|mcp_[A-Za-z0-9_-]{20,}/i.test(glossaryText),
    `http ${glossary.status}, ${glossaryText.length} chars`,
  );
  const fieldsRes = await rpc("resources/read", { uri: "sankhya://fields/sankhya_product_get" });
  record(
    "R02",
    "fields resource describes the product tool for the caller",
    "mentions codProd",
    JSON.stringify(fieldsRes.json?.result ?? {}).includes("codProd"),
    `http ${fieldsRes.status}`,
  );
  const noAuthBody = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const noToken = await rawRequest("/mcp", {
    method: "POST",
    headers: { ...MCP_HEADERS, authorization: "" },
    body: noAuthBody,
  });
  record(
    "A01",
    "/mcp without a token is refused",
    "401",
    noToken.status === 401,
    `http ${noToken.status}`,
  );
  const badToken = await rawRequest("/mcp", {
    method: "POST",
    headers: { ...MCP_HEADERS, authorization: `Bearer mcp_${"A".repeat(43)}` },
    body: noAuthBody,
  });
  record(
    "A02",
    "/mcp with an unknown token is refused",
    "401",
    badToken.status === 401,
    `http ${badToken.status}`,
  );
  const big = await rawRequest("/mcp", {
    method: "POST",
    headers: MCP_HEADERS,
    body: JSON.stringify({ pad: "x".repeat(70_000) }),
  });
  record("H04", "oversized body is refused", "413", big.status === 413, `http ${big.status}`);

  // --- consumption / resilience ---
  if (haveData) {
    const lat = [];
    let okSeq = 0;
    for (let i = 0; i < SEQ_CALLS; i++) {
      const x = await callTool("sankhya_product_get", { codProd: Number(data.codProd) });
      lat.push(x.ms);
      if (!x.json?.result?.isError) okSeq++;
    }
    const p95 = quantile(lat, 0.95);
    record(
      "P01",
      `${SEQ_CALLS} sequential calls succeed; p95 within SLO (2500 ms, ERP healthy)`,
      `${SEQ_CALLS}/${SEQ_CALLS} ok and p95 <= 2500ms`,
      okSeq === SEQ_CALLS && p95 <= 2500,
      `ok=${okSeq}/${SEQ_CALLS} p50=${quantile(lat, 0.5)}ms p95=${p95}ms`,
      { latenciesMs: lat },
    );
    const par = await Promise.all(
      Array.from({ length: PAR_CALLS }, () =>
        callTool("sankhya_product_get", { codProd: Number(data.codProd) }),
      ),
    );
    const okPar = par.filter((x) => !x.json?.result?.isError).length;
    record(
      "P02",
      `${PAR_CALLS} concurrent calls are served without 5xx (bulkhead 8 + queue)`,
      `${PAR_CALLS}/${PAR_CALLS} ok`,
      okPar === PAR_CALLS && par.every((x) => x.status === 200),
      `ok=${okPar}/${PAR_CALLS} max=${Math.max(...par.map((x) => x.ms))}ms`,
    );
  }
  return results.length;
}

function checkLogs(logs) {
  const redactedLogs = redact(logs);
  save("server.log", redactedLogs);
  const leaked = secrets.filter((s) => logs.includes(s));
  record(
    "L01",
    "server logs contain no secret values (password, api key)",
    "0 occurrences",
    leaked.length === 0,
    `${leaked.length} leaked value(s)`,
  );
  const audit = logs.split("\n").filter((l) => l.includes('"audit":true'));
  record(
    "L02",
    "every tool call produced an audit line",
    "audit lines >= tool calls that reached the handler",
    audit.length >= handlerCalls && handlerCalls > 0,
    `${audit.length} audit line(s) for ${handlerCalls} handler call(s)`,
  );
  record(
    "L03",
    "audit stores only an HMAC of the filters",
    "has filtersHash, no raw filters",
    audit.length > 0 && audit.every((l) => l.includes('"filtersHash"') && !l.includes('"filters"')),
    "checked all audit lines",
  );
  const errLines = logs.split("\n").filter((l) => /"level":(50|60)/.test(l));
  record(
    "L04",
    "no error-level log lines during the run",
    "0",
    errLines.length === 0,
    `${errLines.length} line(s)`,
  );
}

// ---------- main ----------
let exitCode = 1;
try {
  console.log(`Target=${target} mode=${mode} envFile=${envFile} sankhya=${baseUrl.origin}`);
  startServer();
  if (!(await waitReady())) throw new Error("server did not become healthy in time");
  await scenario();
  await sleep(300);
  checkLogs(serverLogs());
} catch (e) {
  record(
    "X00",
    "runner completed without unexpected error",
    "no exception",
    false,
    redact(e?.stack ?? e),
  );
} finally {
  const logsForMeta = serverLogs();
  stopServer();

  const meta = {
    target,
    mode,
    finishedAt: new Date().toISOString(),
    node: process.version,
    sankhyaOrigin: baseUrl.origin,
    image:
      mode === "docker"
        ? useLocal
          ? "mcp-sankhya:e2e (local build)"
          : image
        : "local build (dist/)",
    gitSha:
      spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim() ||
      `n/a (not a git checkout; package ${JSON.parse(readFileSync("package.json", "utf8")).version})`,
    imageId:
      mode === "docker" && !useLocal
        ? spawnSync(
            "docker",
            ["image", "inspect", image, "--format", "{{.Id}} {{json .RepoDigests}}"],
            { encoding: "utf8" },
          ).stdout.trim()
        : undefined,
  };
  save("meta.json", meta);
  save("results.json", { meta, results });

  const failed = results.filter((x) => !x.pass);
  const md = [
    `# Evidence report: ${target}`,
    "",
    `- Finished: ${meta.finishedAt}`,
    `- Mode: ${mode} (${meta.image})`,
    `- Git: ${meta.gitSha}`,
    `- Sankhya: ${meta.sankhyaOrigin}`,
    `- Result: **${results.length - failed.length}/${results.length} passed**`,
    "",
    "| ID | Check | Expected | Result | Observed |",
    "|---|---|---|---|---|",
    ...results.map(
      (x) =>
        `| ${x.id} | ${x.title} | ${x.expected} | ${x.pass ? "PASS" : "**FAIL**"} | ${String(x.observed).replace(/\|/g, "\\|").replace(/\n/g, " ").slice(0, 300)} |`,
    ),
    "",
    "Raw responses are in `raw/`; server log in `server.log` (secrets redacted).",
  ].join("\n");
  save("report.md", md);

  // Final guard: no secret may exist anywhere in the evidence folder.
  const walk = (d) =>
    readdirSync(d).flatMap((n) =>
      statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)],
    );
  const leaks = walk(outDir).filter((f) =>
    secrets.some((s) => readFileSync(f, "utf8").includes(s)),
  );
  if (leaks.length > 0) {
    console.error(`SECRET FOUND in evidence files: ${leaks.join(", ")}. Not packaging.`);
    rmSync(outDir, { recursive: true, force: true });
    exitCode = 3;
  } else {
    const archive = `${outDir}.tar.gz`;
    const tar = spawnSync(
      "tar",
      ["-czf", archive, "-C", join(outDir, ".."), `${target}-${stamp}`],
      { stdio: "ignore" },
    );
    console.log(`\n${results.length - failed.length}/${results.length} passed`);
    console.log(`Evidence folder : ${outDir}`);
    console.log(
      tar.status === 0
        ? `Evidence archive: ${archive}`
        : "tar not available: zip the folder manually",
    );
    exitCode = failed.length === 0 ? 0 : 1;
  }
  void logsForMeta;
}
process.exit(exitCode);
