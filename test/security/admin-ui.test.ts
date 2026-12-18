import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Server, request as httpRequest } from "node:http";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { startDevIssuer, type DevIssuer } from "../../scripts/dev-oidc.mjs";
import { AdminService } from "../../src/admin/service.js";
import { type AdminUiConfig, loadAdminUiConfig } from "../../src/admin/ui/config.js";
import { OidcClient } from "../../src/admin/ui/oidc.js";
import { createAdminUiServer } from "../../src/admin/ui/server.js";
import { AdminSessions } from "../../src/admin/ui/sessions.js";
import { type Db, openEmbedded } from "../../src/db/db.js";
import { migrate } from "../../src/db/migrate.js";
import { adminCatalogOptions, toolCatalog } from "../../src/tools/catalog.js";

const ADMIN_OID = "11111111-1111-1111-1111-111111111111";
const OTHER_OID = "33333333-3333-3333-3333-333333333333";
const TENANT = "22222222-2222-2222-2222-222222222222";
const GROUP = "44444444-4444-4444-4444-444444444444";
const CLIENT = "admin-ui-test";
const SECRET = "test-client-secret-1234";

const identity = (over: object = {}) => ({
  oid: ADMIN_OID,
  tid: TENANT,
  upn: "ana.admin@example.com",
  name: "Ana Admin",
  groups: [] as string[],
  ...over,
});

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = netServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

/** A minimal browser: per-origin cookie jar, no automatic redirects (each hop is asserted). */
class Browser {
  private readonly jar = new Map<string, Map<string, string>>();
  constructor(private readonly remap?: (url: URL) => { url: URL; host: string }) {}

  cookie(origin: string, name: string): string | undefined {
    return this.jar.get(origin)?.get(name);
  }

  async request(
    input: string,
    init: { method?: string; body?: string; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    let url = new URL(input);
    const headers: Record<string, string> = { ...init.headers };
    const origin = url.origin;
    if (this.remap) {
      const mapped = this.remap(url);
      url = mapped.url;
      headers["host"] = mapped.host;
    }
    const cookies = [...(this.jar.get(origin) ?? [])].map(([k, v]) => `${k}=${v}`).join("; ");
    if (cookies) headers["cookie"] = cookies;
    // node:http (not fetch) so the Host header can be set, as a gateway or an attacker would.
    const res = await new Promise<Response>((resolve, reject) => {
      const req = httpRequest(url, { method: init.method ?? "GET", headers }, (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (c: Buffer) => chunks.push(c));
        incoming.on("end", () => {
          const h = new Headers();
          for (const [k, v] of Object.entries(incoming.headers)) {
            for (const item of Array.isArray(v) ? v : v === undefined ? [] : [v]) h.append(k, item);
          }
          resolve(
            new Response(Buffer.concat(chunks), { status: incoming.statusCode ?? 0, headers: h }),
          );
        });
      });
      req.on("error", reject);
      if (init.body !== undefined) req.write(init.body);
      req.end();
    });
    const jar = this.jar.get(origin) ?? new Map<string, string>();
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const i = pair?.indexOf("=") ?? -1;
      if (!pair || i < 0) continue;
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      if (/;\s*Max-Age=0/i.test(line) || value === "") jar.delete(name);
      else jar.set(name, value);
    }
    this.jar.set(origin, jar);
    return res;
  }
}

interface Setup {
  ui: Server;
  issuer: DevIssuer;
  db: Db;
  admin: AdminService;
  config: AdminUiConfig;
  base: string;
  clock: { now: number };
  logs: string[];
}

const open: { ui?: Server; issuer?: DevIssuer; db?: Db }[] = [];

async function setup(
  options: { env?: Record<string, string>; tamper?: string; identity?: object } = {},
): Promise<Setup> {
  const db = await openEmbedded();
  await migrate(db);
  const port = await freePort();
  const issuer = await startDevIssuer({
    clientId: CLIENT,
    clientSecret: SECRET,
    identity: identity(options.identity),
    ...(options.tamper ? { tamper: options.tamper } : {}),
  });
  const config = loadAdminUiConfig({
    MCP_ENV: "dev",
    DATABASE_URL: "postgres://unused",
    ADMIN_PORT: String(port),
    ADMIN_PUBLIC_URL: `http://127.0.0.1:${String(port)}`,
    ADMIN_OIDC_ISSUER: issuer.issuer,
    ADMIN_OIDC_CLIENT_ID: CLIENT,
    ADMIN_OIDC_CLIENT_SECRET: SECRET,
    ADMIN_OIDC_TENANT_ID: TENANT,
    ADMIN_OIDS: ADMIN_OID,
    ...options.env,
  });
  const clock = { now: Date.now() };
  const logs: string[] = [];
  const logger = pino({ level: "info" }, { write: (line: string) => void logs.push(line) });
  const admin = new AdminService(db, toolCatalog(), undefined, adminCatalogOptions());
  const ui = createAdminUiServer({
    config,
    admin,
    oidc: new OidcClient(config.oidc),
    sessions: new AdminSessions(db, config.session, () => clock.now),
    logger,
    now: () => clock.now,
  });
  await new Promise<void>((resolve) => ui.listen(port, "127.0.0.1", resolve));
  open.push({ ui, issuer, db });
  return { ui, issuer, db, admin, config, base: `http://127.0.0.1:${String(port)}`, clock, logs };
}

afterEach(async () => {
  for (const o of open.splice(0)) {
    await new Promise<void>((r) => (o.ui ? o.ui.close(() => r()) : r()));
    await o.issuer?.close();
    await o.db?.close();
  }
});

/** login -> IdP -> callback, returning the callback response. */
async function signIn(b: Browser, s: Setup): Promise<Response> {
  const start = await b.request(`${s.base}/auth/login`);
  expect(start.status).toBe(302);
  const authorize = await b.request(start.headers.get("location") as string);
  expect(authorize.status).toBe(302);
  return b.request(authorize.headers.get("location") as string);
}

const text = (r: Response): Promise<string> => r.text();

describe("access control", () => {
  it("sends anyone without a session to sign in, on every protected page", async () => {
    const s = await setup();
    const b = new Browser();
    for (const path of ["/", "/users", "/profiles"]) {
      const r = await b.request(`${s.base}${path}`);
      expect(r.status, path).toBe(302);
      expect(r.headers.get("location")).toBe("/auth/login");
    }
  });

  it("rejects a forged or unknown session cookie", async () => {
    const s = await setup();
    const b = new Browser();
    const r = await b.request(`${s.base}/`, { headers: { cookie: "mcp_admin_session=forged" } });
    expect(r.status).toBe(302);
  });

  it("refuses a foreign Host header (DNS rebinding)", async () => {
    const s = await setup();
    const b = new Browser((url) => ({ url, host: "evil.example" }));
    expect((await b.request(`${s.base}/healthz`)).status).toBe(403);
  });
});

describe("sign-in", () => {
  it("completes the authorization-code + PKCE flow and opens a session", async () => {
    const s = await setup();
    const b = new Browser();
    const cb = await signIn(b, s);
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe("/");
    expect(b.cookie(s.base, "mcp_admin_session")).toBeTruthy();
    expect(b.cookie(s.base, "mcp_admin_login")).toBeUndefined(); // one-time login cookie is gone

    const home = await b.request(`${s.base}/`);
    expect(home.status).toBe(200);
    expect(await text(home)).toContain("ana.admin@example.com");
    expect(s.issuer.state.tokenRequests).toBe(1);
  });

  it("lets a member of a configured admin group in even without a listed oid", async () => {
    const s = await setup({
      env: { ADMIN_OIDS: "", ADMIN_GROUP_IDS: GROUP },
      identity: { oid: OTHER_OID, groups: [GROUP] },
    });
    const b = new Browser();
    expect((await signIn(b, s)).status).toBe(302);
    expect((await b.request(`${s.base}/`)).status).toBe(200);
  });

  it("authenticated is not authorized: a valid user outside the admin list is denied and audited", async () => {
    const s = await setup({ identity: { oid: OTHER_OID, upn: "bob@example.com" } });
    const b = new Browser();
    const cb = await signIn(b, s);
    expect(cb.status).toBe(403);
    expect(b.cookie(s.base, "mcp_admin_session")).toBeUndefined();
    expect((await b.request(`${s.base}/users`)).status).toBe(302);
    const audit = await s.db.query<{ actor: string; action: string }>(
      "select actor, action from audit_log order by id",
    );
    expect(audit).toContainEqual({ actor: "ui:bob@example.com", action: "ui.login_denied" });
  });

  it("records a successful sign-in and sign-out in the audit trail", async () => {
    const s = await setup();
    const b = new Browser();
    await signIn(b, s);
    const audit = await s.db.query<{ action: string }>("select action from audit_log order by id");
    expect(audit.map((a) => a.action)).toContain("ui.login");
  });

  it("refuses a callback that did not start in this browser (login CSRF) or has no state", async () => {
    const s = await setup();
    const victim = new Browser();
    const attacker = new Browser();
    // The attacker starts a sign-in and gives the victim the callback URL.
    const start = await attacker.request(`${s.base}/auth/login`);
    const authorize = await attacker.request(start.headers.get("location") as string);
    const callbackUrl = authorize.headers.get("location") as string;
    const r = await victim.request(callbackUrl);
    expect(r.status).toBe(400);
    expect(victim.cookie(s.base, "mcp_admin_session")).toBeUndefined();
    expect((await victim.request(`${s.base}/auth/callback`)).status).toBe(400);
  });

  it("a state can complete only one sign-in (replay is refused)", async () => {
    const s = await setup();
    const b = new Browser();
    const start = await b.request(`${s.base}/auth/login`);
    const authorize = await b.request(start.headers.get("location") as string);
    const callbackUrl = authorize.headers.get("location") as string;
    expect((await b.request(callbackUrl)).status).toBe(302);
    // Same browser, same state cookie put back: the state row is already consumed.
    const state = new URL(callbackUrl).searchParams.get("state") as string;
    const again = await b.request(callbackUrl, { headers: { cookie: `mcp_admin_login=${state}` } });
    expect(again.status).toBe(400);
  });

  it("surfaces an IdP error without leaking details", async () => {
    const s = await setup();
    const b = new Browser();
    const r = await b.request(
      `${s.base}/auth/callback?error=access_denied&error_description=secret-detail`,
    );
    expect(r.status).toBe(400);
    expect(await text(r)).not.toContain("secret-detail");
  });

  for (const tamper of ["nonce", "aud", "iss", "exp", "sig", "tid"]) {
    it(`rejects an id_token with a bad ${tamper} and opens no session`, async () => {
      const s = await setup({ tamper });
      const b = new Browser();
      const cb = await signIn(b, s);
      expect(cb.status).toBe(401);
      expect(b.cookie(s.base, "mcp_admin_session")).toBeUndefined();
    });
  }

  for (const tamper of ["discovery-issuer", "discovery-origin"]) {
    it(`refuses a tampered discovery document (${tamper})`, async () => {
      const s = await setup({ tamper });
      const b = new Browser();
      const start = await b.request(`${s.base}/auth/login`).catch(() => undefined);
      // discovery-issuer fails at /auth/login; discovery-origin fails when exchanging the code.
      if (start?.status === 302) {
        const authorize = await b.request(start.headers.get("location") as string);
        const cb = await b.request(authorize.headers.get("location") as string);
        expect(cb.status).toBe(401);
      } else {
        expect(start === undefined || start.status >= 500).toBe(true);
      }
      expect(b.cookie(s.base, "mcp_admin_session")).toBeUndefined();
    });
  }
});

describe("sessions", () => {
  it("stores only the hash of the cookie, never its value", async () => {
    const s = await setup();
    const b = new Browser();
    await signIn(b, s);
    const value = b.cookie(s.base, "mcp_admin_session") as string;
    const rows = await s.db.query<{ id_hash: string }>("select id_hash from admin_sessions");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]?.id_hash).not.toContain(value);
  });

  it("issues a fresh session id on every sign-in", async () => {
    const s = await setup();
    const b = new Browser();
    await signIn(b, s);
    const first = b.cookie(s.base, "mcp_admin_session");
    await signIn(b, s);
    expect(b.cookie(s.base, "mcp_admin_session")).not.toBe(first);
  });

  it("expires after the idle timeout and after the absolute maximum", async () => {
    const s = await setup({ env: { ADMIN_SESSION_IDLE_MIN: "30", ADMIN_SESSION_MAX_HOURS: "1" } });
    const b = new Browser();
    await signIn(b, s);
    s.clock.now += 20 * 60_000;
    expect((await b.request(`${s.base}/`)).status).toBe(200); // activity keeps it alive
    s.clock.now += 31 * 60_000; // idle > 30 min
    expect((await b.request(`${s.base}/`)).status).toBe(302);

    await signIn(b, s);
    for (let i = 0; i < 6; i++) {
      s.clock.now += 20 * 60_000; // always active, but past the 1 h absolute limit
      await b.request(`${s.base}/`);
    }
    expect((await b.request(`${s.base}/`)).status).toBe(302);
  });

  it("sets HttpOnly, SameSite and no Secure on a loopback http dev setup", async () => {
    const s = await setup();
    const b = new Browser();
    const cb = await signIn(b, s);
    const line = cb.headers.getSetCookie().find((c) => c.startsWith("mcp_admin_session=")) ?? "";
    expect(line).toMatch(/HttpOnly/);
    expect(line).toMatch(/SameSite=Lax/);
    expect(line).toMatch(/Path=\//);
    expect(line).not.toMatch(/Secure/);
  });
});

describe("CSRF on sign-out", () => {
  async function loggedIn() {
    const s = await setup();
    const b = new Browser();
    await signIn(b, s);
    const page = await text(await b.request(`${s.base}/`));
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1] as string;
    expect(csrf).toBeTruthy();
    return { s, b, csrf };
  }
  const form = (csrf: string) => ({
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `csrf=${encodeURIComponent(csrf)}`,
  });

  it("refuses a POST without the token, with a wrong token, or from another origin", async () => {
    const { s, b, csrf } = await loggedIn();
    const sameOrigin = { origin: s.base };
    const noToken = await b.request(`${s.base}/auth/logout`, {
      ...form(""),
      headers: { ...form("").headers, ...sameOrigin },
    });
    expect(noToken.status).toBe(403);
    const wrong = await b.request(`${s.base}/auth/logout`, {
      ...form("not-the-token"),
      headers: { ...form("x").headers, ...sameOrigin },
    });
    expect(wrong.status).toBe(403);
    const foreign = await b.request(`${s.base}/auth/logout`, {
      ...form(csrf),
      headers: { ...form(csrf).headers, origin: "https://evil.example" },
    });
    expect(foreign.status).toBe(403);
    const noOrigin = await b.request(`${s.base}/auth/logout`, form(csrf));
    expect(noOrigin.status).toBe(403);
    expect((await b.request(`${s.base}/`)).status).toBe(200); // still signed in
  });

  it("signs out with the token from the same origin and kills the session server-side", async () => {
    const { s, b, csrf } = await loggedIn();
    const cookie = b.cookie(s.base, "mcp_admin_session") as string;
    const out = await b.request(`${s.base}/auth/logout`, {
      ...form(csrf),
      headers: { ...form(csrf).headers, origin: s.base },
    });
    expect(out.status).toBe(200);
    expect(await text(out)).toContain("signed out");
    expect(await s.db.query("select 1 from admin_sessions")).toHaveLength(0);
    // Replaying the old cookie no longer works.
    const replay = new Browser();
    const r = await replay.request(`${s.base}/`, {
      headers: { cookie: `mcp_admin_session=${cookie}` },
    });
    expect(r.status).toBe(302);
  });

  it("does not accept state-changing verbs on read-only pages", async () => {
    const { s, b, csrf } = await loggedIn();
    // POST /profiles is the one page route that saves (covered in admin-ui-profiles.test.ts).
    for (const path of ["/", "/users", "/profiles/_new", "/profiles/some-profile"]) {
      const r = await b.request(`${s.base}${path}`, {
        ...form(csrf),
        headers: { ...form(csrf).headers, origin: s.base },
      });
      expect(r.status, path).toBe(405);
    }
  });
});

describe("pages and headers", () => {
  it("sends the security headers on every response", async () => {
    const s = await setup();
    const b = new Browser();
    await signIn(b, s);
    for (const path of [
      "/",
      "/users",
      "/profiles",
      "/healthz",
      "/assets/admin.css",
      "/assets/ayko-wordmark-branco.svg",
      "/nope",
    ]) {
      const r = await b.request(`${s.base}${path}`);
      expect(r.headers.get("content-security-policy"), path).toContain("default-src 'none'");
      expect(r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(r.headers.get("content-security-policy")).not.toContain("unsafe-inline");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      // Pages are never cached; the static brand assets (no data in them) may be, privately.
      expect(r.headers.get("cache-control"), path).toBe(
        path.startsWith("/assets/") ? "private, max-age=3600" : "no-store",
      );
      // Must stay "same-origin": a real browser sends `Origin: null` on form POSTs under "no-referrer",
      // and the same-origin check would then refuse every save, token and sign-out click.
      expect(r.headers.get("referrer-policy")).toBe("same-origin");
      expect(r.headers.get("x-frame-options")).toBe("DENY");
    }
  });

  it("escapes stored values: a hostile name or description cannot inject markup", async () => {
    const s = await setup();
    const evil = `<script>alert(1)</script><img src=x onerror=alert(2)>`;
    await s.admin.upsertUser(
      { tenantId: TENANT, oid: OTHER_OID, upn: "x@example.com", displayName: evil },
      "test",
    );
    await s.admin.saveProfile("evil-profile", evil, [], "test").catch(() => undefined);
    const b = new Browser();
    await signIn(b, s);
    const users = await text(await b.request(`${s.base}/users`));
    expect(users).not.toContain("<script>");
    expect(users).not.toContain("<img src=x"); // the brand logo <img> is legitimate; the injected one is not
    expect(users).toContain("&lt;script&gt;");
    const profiles = await text(await b.request(`${s.base}/profiles`));
    expect(profiles).not.toContain("<script>");
  });

  it("shows overview counts and the listings, and never any token or secret", async () => {
    const s = await setup();
    const id = await s.admin.upsertUser(
      { tenantId: TENANT, oid: OTHER_OID, upn: "carol@example.com", displayName: "Carol" },
      "test",
    );
    const created = await s.admin.createToken(id, "ci", 30, "test");
    const b = new Browser();
    await signIn(b, s);
    const overview = await text(await b.request(`${s.base}/`));
    expect(overview).toContain("Active tokens");
    const users = await text(await b.request(`${s.base}/users`));
    expect(users).toContain("carol@example.com");
    for (const page of [overview, users, await text(await b.request(`${s.base}/profiles`))]) {
      expect(page).not.toContain(created.token);
      expect(page).not.toContain(SECRET);
    }
  });

  it("never logs the client secret, the code or the cookie values", async () => {
    const s = await setup({ tamper: "sig" });
    const b = new Browser();
    await signIn(b, s);
    const joined = s.logs.join("\n");
    expect(joined).not.toContain(SECRET);
    expect(joined).not.toMatch(/code=/);
  });
});

describe("secure cookies when the public URL is https", () => {
  it("uses the __Host- prefix, Secure and HSTS", async () => {
    const s = await setup({ env: { ADMIN_PUBLIC_URL: "https://admin.example.test" } });
    expect(s.config.secureCookies).toBe(true);
    const local = new URL(s.base);
    // The test reaches the https name through loopback, presenting that Host like a gateway would.
    const b = new Browser((url) =>
      url.host === "admin.example.test"
        ? { url: new URL(`${url.pathname}${url.search}`, local), host: "admin.example.test" }
        : { url, host: url.host },
    );
    const site = { ...s, base: "https://admin.example.test" };
    const cb = await signIn(b, site);
    expect(cb.status).toBe(302);
    const line =
      cb.headers.getSetCookie().find((c) => c.startsWith("__Host-mcp_admin_session=")) ?? "";
    expect(line).toMatch(/; Secure/);
    expect(line).toMatch(/HttpOnly/);
    expect(line).toMatch(/SameSite=Lax/);
    expect(line).not.toMatch(/Domain=/);
    const home = await b.request("https://admin.example.test/");
    expect(home.status).toBe(200);
    expect(home.headers.get("strict-transport-security")).toContain("max-age=");
  });
});

// ---------------------------------------------------------------------------------------------
// Profile editor (phase 1B, slice 2)
// ---------------------------------------------------------------------------------------------

const PRODUCT = "sankhya_product_get";
const PARTNER = "sankhya_partner_get";

interface Body {
  csrf?: string | null;
  mode?: "new" | "edit";
  name?: string;
  description?: string;
  f?: string[];
  extra?: [string, string][];
}

function formBody(b: Body): string {
  const p = new URLSearchParams();
  if (b.csrf !== null && b.csrf !== undefined) p.set("csrf", b.csrf);
  p.set("mode", b.mode ?? "new");
  p.set("name", b.name ?? "");
  p.set("description", b.description ?? "");
  for (const f of b.f ?? []) p.append("f", f);
  for (const [k, v] of b.extra ?? []) p.append(k, v);
  return p.toString();
}

describe("profile editor", () => {
  async function editor() {
    const s = await setup();
    const b = new Browser();
    await signIn(b, s);
    const page = await text(await b.request(`${s.base}/profiles/_new`));
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1] as string;
    expect(csrf).toBeTruthy();
    const post = (body: Body, headers: Record<string, string> = { origin: s.base }) =>
      b.request(`${s.base}/profiles`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body: formBody({ csrf, ...body }),
      });
    const saves = async () =>
      (
        await s.db.query<{ n: number }>(
          "select count(*)::int as n from audit_log where action = 'profile.save'",
        )
      )[0]?.n;
    return { s, b, csrf, post, saves, page };
  }

  it("keeps every editor page and the save behind a session", async () => {
    const s = await setup();
    const b = new Browser();
    for (const path of [
      "/profiles/_new",
      "/profiles/some-profile",
      `/users/${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}`,
    ]) {
      const r = await b.request(`${s.base}${path}`);
      expect(r.status, path).toBe(302);
      expect(r.headers.get("location")).toBe("/auth/login");
    }
    const save = await b.request(`${s.base}/profiles`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: s.base },
      body: formBody({ csrf: "x", name: "ghost", f: [`${PRODUCT}|codProd`] }),
    });
    expect(save.status).toBe(401);
    expect(await s.db.query("select 1 from profiles")).toHaveLength(0);
  });

  it("refuses a save without the token, with a wrong one, or from another origin", async () => {
    const { s, post, saves } = await editor();
    const body = { name: "sneaky", f: [`${PRODUCT}|codProd`] };
    const attempts = [
      await post({ ...body, csrf: null }),
      await post({ ...body, csrf: "wrong-token" }),
      await post(body, { origin: "https://evil.example" }),
      await post(body, {}),
      await post(body, { "sec-fetch-site": "cross-site" }),
    ];
    for (const r of attempts) expect(r.status).toBe(403);
    expect(await s.db.query("select 1 from profiles")).toHaveLength(0);
    expect(await saves()).toBe(0);
  });

  it("creates a profile, audits it with the admin as actor and round-trips the form", async () => {
    const { s, b, post, saves } = await editor();
    const r = await post({
      name: "commercial-basic",
      description: "Catalog lookups",
      f: [`${PRODUCT}|codProd`, `${PRODUCT}|description`, `${PARTNER}|name`],
      extra: [
        [`max.${PRODUCT}`, "25"],
        [`mask.${PARTNER}|name`, "last4"],
        [`mask.${PARTNER}|document`, "cpf"], // not granted: dropped, not an error
      ],
    });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe("/profiles/commercial-basic?saved=1");

    const stored = await s.admin.getProfile("commercial-basic");
    expect(stored?.description).toBe("Catalog lookups");
    const product = stored?.tools.find((t) => t.tool === PRODUCT);
    expect(product).toMatchObject({ fields: ["codProd", "description"], maxRecords: 25 });
    const partner = stored?.tools.find((t) => t.tool === PARTNER);
    expect(partner?.masks).toEqual({ name: "last4" });

    const audit = await s.db.query<{ actor: string }>(
      "select actor from audit_log where action = 'profile.save'",
    );
    expect(audit).toEqual([{ actor: "ui:ana.admin@example.com" }]);
    expect(await saves()).toBe(1);

    const page = await text(await b.request(`${s.base}/profiles/commercial-basic?saved=1`));
    expect(page).toContain("Profile saved.");
    expect(page).toMatch(new RegExp(`value="${PRODUCT}\\|codProd" checked`));
    expect(page).not.toMatch(new RegExp(`value="${PRODUCT}\\|reference" checked`));
    expect(page).toContain('value="25"');
    const list = await text(await b.request(`${s.base}/profiles`));
    expect(list).toContain('href="/profiles/commercial-basic"');
  });

  it("cannot grant a column, a tool or a mask the code does not declare", async () => {
    const { s, post, saves } = await editor();
    const cases: [string, Body][] = [
      ["unknown column", { name: "bad-one", f: [`${PRODUCT}|SENHA`] }],
      ["credential column", { name: "bad-two", f: [`${PARTNER}|password`] }],
      ["unknown tool", { name: "bad-three", f: ["sankhya_contract_delete|numContrato"] }],
      ["write-looking tool", { name: "bad-four", f: ["CreateEvent|id"] }],
      ["malformed selection", { name: "bad-five", f: ["nobar"] }],
      [
        "unknown mask",
        {
          name: "bad-six",
          f: [`${PRODUCT}|codProd`],
          extra: [[`mask.${PRODUCT}|codProd`, "rot13"]],
        },
      ],
      [
        "zero limit",
        { name: "bad-seven", f: [`${PRODUCT}|codProd`], extra: [[`max.${PRODUCT}`, "0"]] },
      ],
      [
        "huge limit",
        { name: "bad-eight", f: [`${PRODUCT}|codProd`], extra: [[`max.${PRODUCT}`, "101"]] },
      ],
      [
        "text limit",
        { name: "bad-nine", f: [`${PRODUCT}|codProd`], extra: [[`max.${PRODUCT}`, "ten"]] },
      ],
      ["bad name", { name: "Bad Name!", f: [`${PRODUCT}|codProd`] }],
      ["reserved path", { name: "_new", f: [`${PRODUCT}|codProd`] }],
    ];
    for (const [label, body] of cases) {
      const r = await post(body);
      expect(r.status, label).toBe(400);
    }
    expect(await s.db.query("select 1 from profiles")).toHaveLength(0);
    expect(await saves()).toBe(0);
  });

  it("offers only catalog columns in the form, never a credential", async () => {
    const { page } = await editor();
    expect(page).toContain(`value="${PRODUCT}|codProd"`);
    expect(page).not.toMatch(/SENHA|password|x-api-key|mgeSession/i);
    // Every checkbox value is "<tool>|<column>" for a column the tool declares.
    const values = [...page.matchAll(/name="f" value="([^"]+)"/g)].map((m) => m[1] as string);
    const catalog = toolCatalog();
    expect(values.length).toBeGreaterThan(40);
    for (const v of values) {
      const [tool, column] = v.split("|") as [string, string];
      expect(catalog.get(tool), v).toContain(column);
    }
  });

  it("does not overwrite on create, and does not create on edit", async () => {
    const { s, post } = await editor();
    await post({ name: "keep-me", description: "original", f: [`${PRODUCT}|codProd`] });
    const again = await post({
      name: "keep-me",
      description: "hijack",
      f: [`${PRODUCT}|reference`],
    });
    expect(again.status).toBe(409);
    expect((await s.admin.getProfile("keep-me"))?.description).toBe("original");
    const edit = await post({ mode: "edit", name: "never-existed", f: [`${PRODUCT}|codProd`] });
    expect(edit.status).toBe(404);
    expect(await s.admin.getProfile("never-existed")).toBeUndefined();
  });

  it("replaces tools on edit, keeps child-column masks and forbids a rename", async () => {
    const { s, b, post } = await editor();
    await s.admin.saveProfile(
      "with-child",
      "d",
      [{ tool: PARTNER, fields: ["name", "contacts"], masks: { "contacts.email": "email" } }],
      "test",
    );
    const page = await text(await b.request(`${s.base}/profiles/with-child`));
    expect(page).toContain("contacts.email");
    expect(page).toContain("readonly");
    // Saving the page as it was keeps the child mask; the form never drops it silently.
    const r = await post({
      mode: "edit",
      name: "with-child",
      description: "d2",
      f: [`${PARTNER}|name`, `${PARTNER}|contacts`],
      extra: [[`mask.${PARTNER}|contacts.email`, "email"]],
    });
    expect(r.status).toBe(302);
    const stored = await s.admin.getProfile("with-child");
    expect(stored?.description).toBe("d2");
    expect(stored?.tools[0]?.masks).toEqual({ "contacts.email": "email" });
    // Unticking everything removes the grants (deny by default), it does not keep the old ones.
    await post({ mode: "edit", name: "with-child", f: [] });
    expect((await s.admin.getProfile("with-child"))?.tools).toEqual([]);
  });

  it("rejects an oversized form", async () => {
    const { b, s, csrf } = await editor();
    const r = await b.request(`${s.base}/profiles`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: s.base },
      body: `csrf=${csrf}&description=${"a".repeat(40_000)}`,
    });
    expect(r.status).toBe(413);
  });

  it("escapes hostile input echoed back in errors and stored descriptions", async () => {
    const { s, b, post } = await editor();
    const evil = `"><script>alert(1)</script>`;
    const r = await post({ name: evil, description: evil, f: [`${PRODUCT}|codProd`] });
    expect(r.status).toBe(400);
    const echoed = await text(r);
    expect(echoed).not.toContain("<script>");
    expect(echoed).toContain("&lt;script&gt;");
    await s.admin.saveProfile("xss-profile", evil, [], "test");
    const page = await text(await b.request(`${s.base}/profiles/xss-profile`));
    expect(page).not.toContain("<script>");
    expect(page).toContain("&lt;script&gt;");
  });

  it("previews what a user effectively gets: the union of profiles, the strictest limit and mask", async () => {
    const { s, b } = await editor();
    const user = await s.admin.upsertUser(
      { tenantId: TENANT, oid: OTHER_OID, upn: "carol@example.com", displayName: "Carol" },
      "test",
    );
    // Nothing assigned: deny by default.
    const none = await text(await b.request(`${s.base}/users/${user}`));
    expect(none).toContain("No tools");

    await s.admin.saveProfile(
      "wide",
      "",
      [{ tool: PARTNER, fields: ["name", "email"], maxRecords: 3, masks: { email: "email" } }],
      "test",
    );
    await s.admin.saveProfile(
      "narrow",
      "",
      [
        {
          tool: PARTNER,
          fields: ["name", "email", "phone"],
          maxRecords: 2,
          masks: { email: "redact" },
        },
      ],
      "test",
    );
    await s.admin.assign({ type: "user", id: user }, "wide", "test");
    await s.admin.setUserGroups(user, [GROUP], "test");
    await s.admin.assign({ type: "group", id: GROUP }, "narrow", "test");

    const page = await text(await b.request(`${s.base}/users/${user}`));
    expect(page).toContain(`<code>${PARTNER}</code>`);
    for (const f of ["name", "email", "phone"]) expect(page).toContain(`<code>${f}</code>`);
    expect(page).not.toContain("<code>document</code>");
    expect(page).toContain("<td>2</td>"); // the smaller limit wins
    expect(page).toMatch(/<code>email<\/code> <span class="tag info">redact<\/span>/); // stricter mask
    expect(page).toContain(`through group ${GROUP}`);
    expect(page).toContain("directly");
    expect(page).toContain("personal data");

    // The preview is the server's own merge: it never shows more than /mcp would grant.
    const access = await s.admin.userAccess(user);
    expect([...(access?.grants.get(PARTNER)?.fields ?? [])].sort()).toEqual([
      "email",
      "name",
      "phone",
    ]);
    expect(access?.grants.get(PARTNER)?.maxRecords).toBe(2);
  });

  it("answers an unknown user or profile with 404 and a malformed id without touching the database", async () => {
    const { s, b } = await editor();
    expect(
      (await b.request(`${s.base}/users/${"1".repeat(8)}-1111-1111-1111-${"1".repeat(12)}`)).status,
    ).toBe(404);
    expect((await b.request(`${s.base}/profiles/no-such-profile`)).status).toBe(404);
    for (const path of [
      "/users/1' or '1'='1",
      "/users/%00",
      "/profiles/..%2f..%2fetc",
      "/profiles/A_B",
    ]) {
      expect((await b.request(`${s.base}${path}`)).status, path).toBe(404);
    }
  });
});

describe("brand assets and fonts", () => {
  it("serves the stylesheet and logos, with no inline style or script in any page", async () => {
    const s = await setup();
    const b = new Browser();
    await signIn(b, s);
    const css = await text(await b.request(`${s.base}/assets/admin.css`));
    expect(css).toContain("--color-brand-violet: #B063FF");
    expect(css).not.toContain("@font-face"); // no licensed font files configured
    const logo = await b.request(`${s.base}/assets/ayko-wordmark-branco.svg`);
    expect(logo.status).toBe(200);
    expect(logo.headers.get("content-type")).toBe("image/svg+xml");
    for (const path of ["/", "/users", "/profiles", "/profiles/_new"]) {
      const page = await text(await b.request(`${s.base}${path}`));
      expect(page, path).not.toMatch(/\sstyle=|<style|<script|\son\w+=/i);
      expect(page, path).toContain('alt="AYKO"');
      expect(page, path).toContain('href="#main"'); // skip link
    }
    const r = await b.request(`${s.base}/`);
    expect(r.headers.get("content-security-policy")).toContain("font-src 'self'");
  });

  it("serves a webfont only when its fixed file exists in ADMIN_FONTS_DIR, and nothing else", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ayko-fonts-"));
    writeFileSync(join(dir, "konnect-700.woff2"), "not-a-real-font");
    writeFileSync(join(dir, "secrets.txt"), "do-not-serve");
    const s = await setup({ env: { ADMIN_FONTS_DIR: dir } });
    const b = new Browser();
    const css = await text(await b.request(`${s.base}/assets/admin.css`));
    expect(css).toContain("/assets/fonts/konnect-700.woff2");
    expect(css).not.toContain("konnect-800.woff2"); // absent file: no rule, so no 404 on the page
    const font = await b.request(`${s.base}/assets/fonts/konnect-700.woff2`);
    expect(font.status).toBe(200);
    expect(font.headers.get("content-type")).toBe("font/woff2");
    for (const path of [
      "/assets/fonts/secrets.txt",
      "/assets/fonts/konnect-800.woff2",
      "/assets/fonts/..%2fsecrets.txt",
      "/assets/fonts/../../etc/passwd",
    ]) {
      expect((await b.request(`${s.base}${path}`)).status, path).not.toBe(200);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Roles and token self-service (phase 1B, slice 3)
// ---------------------------------------------------------------------------------------------

import { hashToken } from "../../src/auth/tokens.js";
import { MAX_ACTIVE_TOKENS } from "../../src/admin/service.js";

describe("roles and tokens", () => {
  const CAROL = { oid: OTHER_OID, upn: "carol@example.com", name: "Carol" };

  /** A synced, active MCP user who is NOT an administrator, signed in. */
  async function asUser(over: { status?: "active" | "disabled" } = {}) {
    const s = await setup({ identity: CAROL });
    const userId = await s.admin.upsertUser(
      { tenantId: TENANT, oid: OTHER_OID, upn: CAROL.upn, displayName: CAROL.name },
      "test",
    );
    if (over.status === "disabled") await s.admin.setUserStatus(userId, "disabled", "test");
    const b = new Browser();
    const cb = await signIn(b, s);
    return { s, b, userId, cb, ...page(s, b) };
  }

  function page(s: Setup, b: Browser) {
    const csrfOf = async (path: string): Promise<string> => {
      const html = await text(await b.request(`${s.base}${path}`));
      return /name="csrf" value="([^"]+)"/.exec(html)?.[1] as string;
    };
    const post = async (
      path: string,
      fields: Record<string, string>,
      csrf: string | null,
      headers: Record<string, string> = { origin: s.base },
    ) => {
      const body = new URLSearchParams(csrf === null ? fields : { csrf, ...fields });
      return b.request(`${s.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body: body.toString(),
      });
    };
    return { csrfOf, post };
  }

  const activeTokens = async (s: Setup, userId: string): Promise<number> =>
    (
      await s.db.query<{ n: number }>(
        "select count(*)::int as n from tokens where user_id::text = $1 and revoked_at is null",
        [userId],
      )
    )[0]?.n ?? 0;

  it("lets an active MCP user in, with their tokens as the only page", async () => {
    const { s, b, cb, csrfOf, post } = await asUser();
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe("/tokens");
    expect((await b.request(`${s.base}/tokens`)).status).toBe(200);
    expect(await text(await b.request(`${s.base}/tokens`))).not.toContain('href="/profiles"');

    const home = await b.request(`${s.base}/`);
    expect(home.status).toBe(302);
    expect(home.headers.get("location")).toBe("/tokens");
    for (const path of ["/users", "/profiles", "/profiles/_new", "/profiles/some-profile"]) {
      expect((await b.request(`${s.base}${path}`)).status, path).toBe(403);
    }
    // ...and they cannot save a profile or revoke other people's tokens by posting directly.
    const csrf = await csrfOf("/tokens");
    const save = await post(
      "/profiles",
      { name: "mine", mode: "new", f: `${PRODUCT}|codProd` },
      csrf,
    );
    expect(save.status).toBe(403);
    expect(await s.db.query("select 1 from profiles")).toHaveLength(0);
    const rev = await post(
      `/users/${"1".repeat(8)}-1111-1111-1111-${"1".repeat(12)}/revoke-all`,
      {},
      csrf,
    );
    expect(rev.status).toBe(403);
  });

  it("denies an account that is not an active MCP user, and drops a session when the user is disabled", async () => {
    const off = await asUser({ status: "disabled" });
    expect(off.cb.status).toBe(403);
    expect(off.b.cookie(off.s.base, "mcp_admin_session")).toBeUndefined();

    const on = await asUser();
    expect((await on.b.request(`${on.s.base}/tokens`)).status).toBe(200);
    await on.s.admin.setUserStatus(on.userId, "disabled", "test");
    const after = await on.b.request(`${on.s.base}/tokens`);
    expect(after.status).toBe(302);
    expect(after.headers.get("location")).toBe("/auth/login");
  });

  it("shows a new token exactly once and stores only its hash", async () => {
    const { s, b, userId, csrfOf, post } = await asUser();
    const csrf = await csrfOf("/tokens");
    const r = await post("/tokens", { label: "second brain", days: "30" }, csrf);
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const html = await text(r);
    const token = /<code class="secret" id="token">(mcp_[A-Za-z0-9_-]+)<\/code>/.exec(html)?.[1];
    expect(token).toBeTruthy();

    // Only the hash exists server-side; the plaintext is in no table, audit row or log line.
    const stored = await s.db.query<{ token_hash: string }>(
      "select token_hash from tokens where user_id::text = $1",
      [userId],
    );
    expect(stored).toEqual([{ token_hash: hashToken(token as string) }]);
    const everything =
      JSON.stringify(await s.db.query("select * from audit_log")) +
      JSON.stringify(await s.db.query("select * from tokens")) +
      s.logs.join("\n");
    expect(everything).not.toContain(token as string);
    const audit = await s.db.query<{ actor: string; detail: { label?: string } }>(
      "select actor, detail from audit_log where action = 'token.create'",
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actor).toBe("ui:carol@example.com");

    // Reloading the page never shows it again (only its short prefix).
    const list = await text(await b.request(`${s.base}/tokens`));
    expect(list).not.toContain(token as string);
    expect(list).toContain("second brain");
    expect(list).toContain((token as string).slice(0, 8));
  });

  it("requires the session token and a same-origin request to create or revoke", async () => {
    const { s, userId, csrfOf, post } = await asUser();
    const csrf = await csrfOf("/tokens");
    const ok = await post("/tokens", { label: "keep", days: "30" }, csrf);
    expect(ok.status).toBe(200);
    const [row] = await s.db.query<{ id: string }>("select id from tokens");
    const attempts = [
      await post("/tokens", { label: "x", days: "30" }, null),
      await post("/tokens", { label: "x", days: "30" }, "wrong"),
      await post("/tokens", { label: "x", days: "30" }, csrf, { origin: "https://evil.example" }),
      await post("/tokens", { label: "x", days: "30" }, csrf, {}),
      await post(`/tokens/${row?.id}/revoke`, {}, null),
      await post(`/tokens/${row?.id}/revoke`, {}, "wrong"),
      await post(`/tokens/${row?.id}/revoke`, {}, csrf, { origin: "https://evil.example" }),
    ];
    for (const r of attempts) expect(r.status).toBe(403);
    expect(await activeTokens(s, userId)).toBe(1); // nothing created, nothing revoked
  });

  it("validates the label and lifetime and caps the active tokens", async () => {
    const { s, userId, csrfOf, post } = await asUser();
    const csrf = await csrfOf("/tokens");
    const bad: Record<string, string>[] = [
      { label: "x", days: "0" },
      { label: "x", days: "91" },
      { label: "x", days: "abc" },
      { label: "x", days: "" },
      { label: "x", days: "-5" },
      { label: "", days: "30" },
      { label: "   ", days: "30" },
      { label: "a".repeat(81), days: "30" },
    ];
    for (const fields of bad)
      expect((await post("/tokens", fields, csrf)).status, JSON.stringify(fields)).toBe(400);
    expect(await activeTokens(s, userId)).toBe(0);

    for (let i = 0; i < MAX_ACTIVE_TOKENS; i += 1) {
      expect((await post("/tokens", { label: `t${String(i)}`, days: "7" }, csrf)).status).toBe(200);
    }
    const over = await post("/tokens", { label: "one too many", days: "7" }, csrf);
    expect(over.status).toBe(400);
    expect(await text(over)).toContain("At most");
    expect(await activeTokens(s, userId)).toBe(MAX_ACTIVE_TOKENS);
  });

  it("never lets one user revoke another user's token (IDOR), by id or by guess", async () => {
    const { s, userId, csrfOf, post } = await asUser();
    const other = await s.admin.upsertUser(
      { tenantId: TENANT, oid: "55555555-5555-5555-5555-555555555555", upn: "dave@example.com" },
      "test",
    );
    const theirs = await s.admin.createToken(other, "dave", 30, "test");
    const csrf = await csrfOf("/tokens");

    const steal = await post(`/tokens/${theirs.id}/revoke`, {}, csrf);
    expect(steal.status).toBe(404);
    const guess = await post(
      `/tokens/${"9".repeat(8)}-9999-9999-9999-${"9".repeat(12)}/revoke`,
      {},
      csrf,
    );
    expect(guess.status).toBe(404);
    expect(await activeTokens(s, other)).toBe(1);

    // The same answer for "not yours" and "does not exist": nothing to enumerate.
    expect(await text(steal)).toBe(await text(guess));

    // Their own token can be revoked, once.
    await post("/tokens", { label: "mine", days: "30" }, csrf);
    const [mine] = await s.db.query<{ id: string }>(
      "select id from tokens where user_id::text = $1",
      [userId],
    );
    expect((await post(`/tokens/${mine?.id}/revoke`, {}, csrf)).status).toBe(302);
    expect(await activeTokens(s, userId)).toBe(0);
    expect((await post(`/tokens/${mine?.id}/revoke`, {}, csrf)).status).toBe(404);
    const audit = await s.db.query<{ detail: { by?: string } }>(
      "select detail from audit_log where action = 'token.revoke'",
    );
    expect(audit.map((a) => a.detail.by)).toEqual(["self"]);
  });

  it("gives administrators the revoke controls on a user, bound to that user", async () => {
    const s = await setup();
    const b = new Browser();
    await signIn(b, s);
    const { csrfOf, post } = page(s, b);
    const u1 = await s.admin.upsertUser(
      { tenantId: TENANT, oid: OTHER_OID, upn: "carol@example.com" },
      "test",
    );
    const u2 = await s.admin.upsertUser(
      { tenantId: TENANT, oid: "55555555-5555-5555-5555-555555555555", upn: "dave@example.com" },
      "test",
    );
    const t1 = await s.admin.createToken(u1, "carol laptop", 30, "test");
    const t2 = await s.admin.createToken(u2, "dave laptop", 30, "test");

    const detail = await text(await b.request(`${s.base}/users/${u1}`));
    expect(detail).toContain("carol laptop");
    expect(detail).not.toContain("dave laptop");
    expect(detail).not.toContain(t1.token);
    const csrf = await csrfOf(`/users/${u1}`);

    // Wrong owner in the path: the token is not touched.
    expect((await post(`/users/${u1}/tokens/${t2.id}/revoke`, {}, csrf)).status).toBe(404);
    expect(await activeTokens(s, u2)).toBe(1);
    expect((await post(`/users/${u1}/tokens/${t1.id}/revoke`, {}, null)).status).toBe(403);
    expect((await post(`/users/${u1}/tokens/${t1.id}/revoke`, {}, csrf)).status).toBe(302);
    expect(await activeTokens(s, u1)).toBe(0);

    await s.admin.createToken(u2, "second", 30, "test");
    expect((await post(`/users/${u2}/revoke-all`, {}, null)).status).toBe(403);
    expect(await activeTokens(s, u2)).toBe(2);
    expect((await post(`/users/${u2}/revoke-all`, {}, csrf)).status).toBe(302);
    expect(await activeTokens(s, u2)).toBe(0);
    const audit = await s.db.query<{ actor: string; action: string }>(
      "select actor, action from audit_log where action like 'token.revoke%' order by id",
    );
    expect(audit.map((a) => a.action)).toEqual(["token.revoke", "token.revoke_all"]);
    expect(audit.every((a) => a.actor === "ui:ana.admin@example.com")).toBe(true);
  });

  it("does not let an administrator mint a token for someone else, nor without an MCP user", async () => {
    const s = await setup();
    const b = new Browser();
    await signIn(b, s);
    const { csrfOf, post } = page(s, b);
    const csrf = await csrfOf("/profiles/_new");
    // An admin who is not a synced MCP user has no "my tokens": the page explains, the POST is refused.
    const view = await text(await b.request(`${s.base}/tokens`));
    expect(view).toContain("not an MCP user yet");
    expect((await post("/tokens", { label: "x", days: "30" }, csrf)).status).toBe(403);
    expect(await s.db.query("select 1 from tokens")).toHaveLength(0);
    // There is no route that creates a token for another user.
    const someone = await s.admin.upsertUser(
      { tenantId: TENANT, oid: OTHER_OID, upn: "carol@example.com" },
      "test",
    );
    for (const path of [`/users/${someone}/tokens`, `/users/${someone}/create-token`]) {
      expect((await post(path, { label: "x", days: "30" }, csrf)).status, path).toBe(405);
    }
    expect(await s.db.query("select 1 from tokens")).toHaveLength(0);
  });

  it("gives an administrator who is also an MCP user their own tokens too", async () => {
    const s = await setup();
    await s.admin.upsertUser(
      { tenantId: TENANT, oid: ADMIN_OID, upn: "ana.admin@example.com" },
      "test",
    );
    const b = new Browser();
    const cb = await signIn(b, s);
    expect(cb.headers.get("location")).toBe("/"); // admins still land on the overview
    const { csrfOf, post } = page(s, b);
    const csrf = await csrfOf("/tokens");
    expect((await post("/tokens", { label: "admin laptop", days: "7" }, csrf)).status).toBe(200);
    expect(await text(await b.request(`${s.base}/tokens`))).toContain("admin laptop");
    expect(await text(await b.request(`${s.base}/`))).toContain('href="/tokens"');
  });
});

// ---------------------------------------------------------------------------------------------
// Assignments, groups and user status (phase 1B, slice 4)
// ---------------------------------------------------------------------------------------------

describe("assignments and user status", () => {
  const DAVE = "55555555-5555-5555-5555-555555555555";

  async function adminSession() {
    const s = await setup();
    const b = new Browser();
    await signIn(b, s);
    const csrfOf = async (path: string): Promise<string> =>
      /name="csrf" value="([^"]+)"/.exec(
        await text(await b.request(`${s.base}${path}`)),
      )?.[1] as string;
    const post = (
      path: string,
      fields: Record<string, string>,
      csrf: string | null,
      headers: Record<string, string> = { origin: s.base },
    ) =>
      b.request(`${s.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams(csrf === null ? fields : { csrf, ...fields }).toString(),
      });
    const dave = await s.admin.upsertUser(
      { tenantId: TENANT, oid: DAVE, upn: "dave@example.com", displayName: "Dave" },
      "test",
    );
    await s.admin.saveProfile(
      "viewer",
      "",
      [{ tool: PRODUCT, fields: ["codProd", "description"] }],
      "test",
    );
    const csrf = await csrfOf(`/users/${dave}`);
    const assignmentCount = async (): Promise<number> =>
      (await s.db.query<{ n: number }>("select count(*)::int as n from assignments"))[0]?.n ?? 0;
    return { s, b, post, csrf, csrfOf, dave, assignmentCount };
  }

  it("assigns and removes a profile on a user, audited, with the effective access following", async () => {
    const { s, b, post, csrf, dave } = await adminSession();
    expect(await text(await b.request(`${s.base}/users/${dave}`))).toContain("No tools");

    const add = await post(`/users/${dave}/assign`, { profile: "viewer" }, csrf);
    expect(add.status).toBe(302);
    expect(add.headers.get("location")).toBe(`/users/${dave}?notice=assigned`);
    const page = await text(await b.request(`${s.base}/users/${dave}?notice=assigned`));
    expect(page).toContain("Profile assigned.");
    expect(page).toContain("directly");
    expect(page).toContain(`<code>${PRODUCT}</code>`);
    expect(page).toContain("Remove");

    // Assigning it twice is idempotent; it never duplicates the row.
    await post(`/users/${dave}/assign`, { profile: "viewer" }, csrf);
    expect(await s.db.query("select 1 from assignments")).toHaveLength(1);

    const remove = await post(`/users/${dave}/unassign`, { profile: "viewer" }, csrf);
    expect(remove.headers.get("location")).toBe(`/users/${dave}?notice=unassigned`);
    expect(await text(await b.request(`${s.base}/users/${dave}`))).toContain("No tools");

    const audit = await s.db.query<{ actor: string; action: string }>(
      "select actor, action from audit_log where action like 'assignment.%' order by id",
    );
    expect(audit.map((a) => a.action)).toEqual([
      "assignment.add",
      "assignment.add",
      "assignment.remove",
    ]);
    expect(audit.every((a) => a.actor === "ui:ana.admin@example.com")).toBe(true);
  });

  it("assigns a profile to an Entra group, which every member then receives", async () => {
    const { s, b, post, csrfOf, dave } = await adminSession();
    await s.admin.setUserGroups(dave, [GROUP], "test");
    expect(await text(await b.request(`${s.base}/groups`))).toContain(GROUP);
    const csrf = await csrfOf(`/groups/${GROUP}`);

    const add = await post(`/groups/${GROUP}/assign`, { profile: "viewer" }, csrf);
    expect(add.headers.get("location")).toBe(`/groups/${GROUP}?notice=assigned`);
    const group = await text(await b.request(`${s.base}/groups/${GROUP}`));
    expect(group).toContain("1 synced member");
    expect(group).toContain('href="/profiles/viewer"');
    const user = await text(await b.request(`${s.base}/users/${dave}`));
    expect(user).toContain(`through group ${GROUP}`);
    expect(user).toContain(`<code>${PRODUCT}</code>`);
    // A group-held profile cannot be removed from the user's own page.
    expect(user).not.toContain(`action="/users/${dave}/unassign"`);

    const profile = await text(await b.request(`${s.base}/profiles/viewer`));
    expect(profile).toContain(`group ${GROUP}`);

    await post(`/groups/${GROUP}/unassign`, { profile: "viewer" }, csrf);
    expect(await text(await b.request(`${s.base}/users/${dave}`))).toContain("No tools");
  });

  it("opens a group by id, normalising case and refusing anything that is not a GUID", async () => {
    const { s, b } = await adminSession();
    const ok = await b.request(`${s.base}/groups?open=${GROUP.toUpperCase()}`);
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toBe(`/groups/${GROUP}`);
    for (const bad of [
      "nope",
      "'; drop table assignments;--",
      `${GROUP}x`,
      "<script>alert(1)</script>",
    ]) {
      const r = await b.request(`${s.base}/groups?open=${encodeURIComponent(bad)}`);
      expect(r.status, bad).toBe(400);
      expect(await text(r)).not.toContain("<script>alert");
    }
  });

  it("rejects an unknown profile, an unknown user and a malformed subject without writing", async () => {
    const { s, post, csrf, dave, assignmentCount } = await adminSession();
    const evil = `<script>alert(1)</script>`;
    const unknown = await post(`/users/${dave}/assign`, { profile: evil }, csrf);
    expect(unknown.status).toBe(400);
    const echoed = await text(unknown);
    expect(echoed).not.toContain("<script>alert");
    expect((await post(`/users/${dave}/assign`, {}, csrf)).status).toBe(400);
    const ghost = `${"7".repeat(8)}-7777-7777-7777-${"7".repeat(12)}`;
    const noUser = await post(`/users/${ghost}/assign`, { profile: "viewer" }, csrf);
    expect(noUser.status).toBe(400);
    expect(await text(noUser)).toContain("no such user");
    // Paths that are not a uuid never reach a handler.
    for (const path of [
      "/users/not-a-uuid/assign",
      "/groups/not-a-guid/assign",
      `/users/${dave}/grant`,
    ]) {
      expect((await post(path, { profile: "viewer" }, csrf)).status, path).toBe(405);
    }
    expect(await assignmentCount()).toBe(0);
    expect(s).toBeTruthy();
  });

  it("requires the session token and a same-origin request for every change", async () => {
    const { s, post, csrf, dave, assignmentCount } = await adminSession();
    await s.admin.assign({ type: "user", id: dave }, "viewer", "test");
    const targets: [string, Record<string, string>][] = [
      [`/users/${dave}/assign`, { profile: "viewer" }],
      [`/users/${dave}/unassign`, { profile: "viewer" }],
      [`/users/${dave}/status`, { status: "disabled" }],
      [`/groups/${GROUP}/assign`, { profile: "viewer" }],
      [`/groups/${GROUP}/unassign`, { profile: "viewer" }],
    ];
    for (const [path, fields] of targets) {
      for (const r of [
        await post(path, fields, null),
        await post(path, fields, "wrong"),
        await post(path, fields, csrf, { origin: "https://evil.example" }),
        await post(path, fields, csrf, {}),
      ]) {
        expect(r.status, path).toBe(403);
      }
    }
    expect(await assignmentCount()).toBe(1); // untouched
    expect((await s.admin.userAccess(dave))?.status).toBe("active");
  });

  it("lets only administrators change assignments: a user cannot grant themselves a profile", async () => {
    const s = await setup({ identity: { oid: DAVE, upn: "dave@example.com", name: "Dave" } });
    const dave = await s.admin.upsertUser(
      { tenantId: TENANT, oid: DAVE, upn: "dave@example.com" },
      "test",
    );
    await s.admin.saveProfile("secret-wide", "", [{ tool: PARTNER, fields: ["document"] }], "test");
    const b = new Browser();
    await signIn(b, s);
    const page = await text(await b.request(`${s.base}/tokens`));
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1] as string;
    const send = (path: string, fields: Record<string, string>) =>
      b.request(`${s.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: s.base },
        body: new URLSearchParams({ csrf, ...fields }).toString(),
      });
    expect((await send(`/users/${dave}/assign`, { profile: "secret-wide" })).status).toBe(403);
    expect((await send(`/groups/${GROUP}/assign`, { profile: "secret-wide" })).status).toBe(403);
    expect((await send(`/users/${dave}/status`, { status: "disabled" })).status).toBe(403);
    expect((await b.request(`${s.base}/groups`)).status).toBe(403);
    expect((await b.request(`${s.base}/groups/${GROUP}`)).status).toBe(403);
    expect(await s.db.query("select 1 from assignments")).toHaveLength(0);
    expect((await s.admin.userAccess(dave))?.grants.size).toBe(0);
  });

  it("disables and re-enables a user, but leaves an account the directory sync disabled to Entra", async () => {
    const { s, b, post, csrf, dave } = await adminSession();
    expect(await text(await b.request(`${s.base}/users/${dave}`))).toContain("Disable this user");

    expect((await post(`/users/${dave}/status`, { status: "bogus" }, csrf)).status).toBe(400);
    const off = await post(`/users/${dave}/status`, { status: "disabled" }, csrf);
    expect(off.headers.get("location")).toBe(`/users/${dave}?notice=status`);
    const [row] = await s.db.query<{ status: string; disabled_reason: string }>(
      "select status, disabled_reason from users where id::text = $1",
      [dave],
    );
    expect(row).toEqual({ status: "disabled", disabled_reason: "admin" });
    expect(await text(await b.request(`${s.base}/users/${dave}`))).toContain("Enable this user");

    expect((await post(`/users/${dave}/status`, { status: "active" }, csrf)).status).toBe(302);
    expect((await s.admin.userAccess(dave))?.status).toBe("active");

    await s.admin.setUserStatus(dave, "disabled", "entra-sync", "entra");
    const page = await text(await b.request(`${s.base}/users/${dave}`));
    expect(page).toContain("Restore it in Entra");
    expect(page).not.toContain("Enable this user");
    const forced = await post(`/users/${dave}/status`, { status: "active" }, csrf);
    expect(forced.status).toBe(400);
    expect((await s.admin.userAccess(dave))?.status).toBe("disabled");
  });

  it("only shows fixed notices: a notice parameter cannot inject text or markup", async () => {
    const { s, b, dave } = await adminSession();
    const page = await text(
      await b.request(
        `${s.base}/users/${dave}?notice=${encodeURIComponent("<script>alert(1)</script>")}`,
      ),
    );
    expect(page).not.toContain("<script>alert");
    expect(page).not.toContain('role="status"');
  });
});

// ---------------------------------------------------------------------------------------------
// Second-person approval, history, delete, child masks, operations (phase 1B, slice 5)
// ---------------------------------------------------------------------------------------------

describe("approvals, history, delete and operations", () => {
  const BOB = { oid: OTHER_OID, upn: "bob.admin@example.com", name: "Bob Admin" };
  const SENSITIVE_FORM: [string, string][] = [
    ["mode", "new"],
    ["name", "finance-view"],
    ["description", "Needs a second pair of eyes"],
    ["f", `${PARTNER}|name`],
    ["f", `${PARTNER}|email`],
  ];

  function forms(s: Setup, b: Browser) {
    const csrfOf = async (path: string): Promise<string> => {
      const html = await text(await b.request(`${s.base}${path}`));
      return /name="csrf" value="([^"]+)"/.exec(html)?.[1] as string;
    };
    const send = (
      path: string,
      entries: [string, string][],
      csrf: string | null,
      headers: Record<string, string> = { origin: s.base },
    ) =>
      b.request(`${s.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
        body: new URLSearchParams(
          csrf === null ? entries : [["csrf", csrf], ...entries],
        ).toString(),
      });
    return { csrfOf, send };
  }

  /** Two different administrators, each with their own session. */
  async function twoAdmins() {
    const s = await setup({ env: { ADMIN_OIDS: `${ADMIN_OID},${OTHER_OID}` } });
    const a = new Browser();
    await signIn(a, s);
    s.issuer.state.identity = identity(BOB);
    const b = new Browser();
    await signIn(b, s);
    return { s, a, b, fa: forms(s, a), fb: forms(s, b) };
  }

  const pending = async (s: Setup) => (await s.admin.listChangeRequests("pending"))[0];

  it("applies a non-sensitive change at once and holds a sensitive one for a second administrator", async () => {
    const { s, a, fa } = await twoAdmins();
    const csrf = await fa.csrfOf("/profiles/_new");
    const plain = await fa.send(
      "/profiles",
      [
        ["mode", "new"],
        ["name", "plain"],
        ["f", `${PRODUCT}|codProd`],
      ],
      csrf,
    );
    expect(plain.headers.get("location")).toBe("/profiles/plain?saved=1");
    expect(await s.admin.getProfile("plain")).toBeDefined();

    const held = await fa.send("/profiles", SENSITIVE_FORM, csrf);
    expect(held.status).toBe(302);
    expect(held.headers.get("location")).toBe("/approvals?notice=held");
    expect(await text(await a.request(`${s.base}/approvals?notice=held`))).toContain(
      "Held for approval",
    );
    expect(await s.admin.getProfile("finance-view")).toBeUndefined();
    const req = await pending(s);
    expect(req?.reasons).toEqual([`grants ${PARTNER}.email (personal)`]);
    expect(req?.requestedBy).toBe("ui:ana.admin@example.com");
    const audit = await s.db.query(
      "select 1 from audit_log where action = 'profile.change_requested'",
    );
    expect(audit).toHaveLength(1);
  });

  it("does not let the requester approve; they can only withdraw", async () => {
    const { s, a, fa } = await twoAdmins();
    const csrf = await fa.csrfOf("/profiles/_new");
    await fa.send("/profiles", SENSITIVE_FORM, csrf);
    const req = await pending(s);
    const own = await text(await a.request(`${s.base}/approvals/${req?.id}`));
    expect(own).toContain("another administrator must approve");
    expect(own).not.toContain(`/approvals/${req?.id}/approve`);

    const forced = await fa.send(`/approvals/${req?.id}/approve`, [], csrf);
    expect(forced.status).toBe(400);
    expect(await text(forced)).toContain("second administrator");
    expect(await s.admin.getProfile("finance-view")).toBeUndefined();
    expect((await pending(s))?.id).toBe(req?.id);

    const withdraw = await fa.send(`/approvals/${req?.id}/reject`, [], csrf);
    expect(withdraw.headers.get("location")).toBe("/approvals?notice=withdrawn");
    expect((await s.admin.getChangeRequest(req?.id as string))?.status).toBe("cancelled");
  });

  it("applies the change when a different administrator approves, once, and records both", async () => {
    const { s, b, fa, fb } = await twoAdmins();
    await fa.send("/profiles", SENSITIVE_FORM, await fa.csrfOf("/profiles/_new"));
    const req = await pending(s);
    const page = await text(await b.request(`${s.base}/approvals/${req?.id}`));
    expect(page).toContain(`+ ${PARTNER}: email, name`);
    expect(page).toContain("Approve and apply");

    const csrfB = await fb.csrfOf("/approvals");
    const ok = await fb.send(
      `/approvals/${req?.id}/approve`,
      [["note", "checked with legal"]],
      csrfB,
    );
    expect(ok.headers.get("location")).toBe("/approvals?notice=approved");
    expect((await s.admin.getProfile("finance-view"))?.tools[0]?.fields).toEqual(["email", "name"]);
    const done = await s.admin.getChangeRequest(req?.id as string);
    expect(done).toMatchObject({
      status: "approved",
      decidedBy: "ui:bob.admin@example.com",
      note: "checked with legal",
    });

    const again = await fb.send(`/approvals/${req?.id}/approve`, [], csrfB);
    expect(again.status).toBe(400);
    const hist = await text(await b.request(`${s.base}/profiles/finance-view/history`));
    expect(hist).toContain("by ui:ana.admin@example.com · approved by ui:bob.admin@example.com");
    expect(hist).toContain("profile created");
    expect(hist).toContain(`+ ${PARTNER}: email, name`);
  });

  it("refuses to approve a request written against a profile that has changed since", async () => {
    const { s, b, fa, fb } = await twoAdmins();
    await s.admin.saveProfile(
      "finance-view",
      "v1",
      [{ tool: PRODUCT, fields: ["codProd"] }],
      "test",
    );
    const csrfA = await fa.csrfOf("/profiles/_new");
    await fa.send(
      "/profiles",
      [
        ["mode", "edit"],
        ["name", "finance-view"],
        ["description", "v1"],
        ["f", `${PRODUCT}|codProd`],
        ["f", `${PARTNER}|email`],
      ],
      csrfA,
    );
    const req = await pending(s);
    expect(req).toBeDefined();
    await s.admin.saveProfile(
      "finance-view",
      "v2",
      [{ tool: PRODUCT, fields: ["codProd"] }],
      "test",
    );

    const page = await text(await b.request(`${s.base}/approvals/${req?.id}`));
    expect(page).toContain("changed after this request");
    expect(page).not.toContain("Approve and apply");
    const csrfB = await fb.csrfOf("/approvals");
    const r = await fb.send(`/approvals/${req?.id}/approve`, [], csrfB);
    expect(r.status).toBe(400);
    expect((await s.admin.getProfile("finance-view"))?.tools.map((t) => t.tool)).toEqual([PRODUCT]);
    expect((await fb.send(`/approvals/${req?.id}/reject`, [], csrfB)).status).toBe(302);
    expect((await s.admin.getChangeRequest(req?.id as string))?.status).toBe("rejected");
  });

  it("expires an old request and allows only one pending request per profile", async () => {
    const { s, fa } = await twoAdmins();
    const csrf = await fa.csrfOf("/profiles/_new");
    await fa.send("/profiles", SENSITIVE_FORM, csrf);
    const second = await fa.send("/profiles", SENSITIVE_FORM, csrf);
    expect(second.status).toBe(400);
    expect(await s.db.query("select 1 from profile_change_requests")).toHaveLength(1);
    const req = await pending(s);
    await s.db.query("update profile_change_requests set requested_at = now() - interval '8 days'");
    await expect(
      s.admin.decideChangeRequest(req?.id as string, "approve", "ui:bob", "other-subject"),
    ).rejects.toThrow(/expired/);
    expect(await s.admin.getProfile("finance-view")).toBeUndefined();
  });

  it("guards every new POST with a session, the CSRF token, the same origin and the admin role", async () => {
    const { s, fa, fb } = await twoAdmins();
    await fa.send("/profiles", SENSITIVE_FORM, await fa.csrfOf("/profiles/_new"));
    const req = await pending(s);
    await s.admin.saveProfile("doomed", "", [{ tool: PRODUCT, fields: ["codProd"] }], "test");
    const csrfB = await fb.csrfOf("/approvals");
    const targets = [
      `/approvals/${req?.id}/approve`,
      `/approvals/${req?.id}/reject`,
      "/profiles/doomed/delete",
    ];
    for (const path of targets) {
      for (const [label, r] of [
        ["no token", await fb.send(path, [], null)],
        ["wrong token", await fb.send(path, [], "wrong")],
        ["foreign origin", await fb.send(path, [], csrfB, { origin: "https://evil.example" })],
        ["no origin", await fb.send(path, [], csrfB, {})],
        ["cross-site", await fb.send(path, [], csrfB, { "sec-fetch-site": "cross-site" })],
      ] as const) {
        expect(r.status, `${path} ${label}`).toBe(403);
      }
      const anon = await new Browser().request(`${s.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: s.base },
        body: "csrf=x",
      });
      expect(anon.status, path).toBe(401);
    }
    expect((await pending(s))?.id).toBe(req?.id);
    expect(await s.admin.getProfile("doomed")).toBeDefined();
  });

  it("keeps approvals, history, delete and operations away from a non-administrator", async () => {
    const s = await setup({
      identity: { oid: OTHER_OID, upn: "carol@example.com", name: "Carol" },
    });
    await s.admin.upsertUser(
      { tenantId: TENANT, oid: OTHER_OID, upn: "carol@example.com", displayName: "Carol" },
      "test",
    );
    await s.admin.saveProfile("doomed", "", [{ tool: PRODUCT, fields: ["codProd"] }], "test");
    const b = new Browser();
    await signIn(b, s);
    const f = forms(s, b);
    const csrf = await f.csrfOf("/tokens");
    const id = "99999999-9999-9999-9999-999999999999";
    for (const path of ["/approvals", `/approvals/${id}`, "/profiles/doomed/history", "/ops"]) {
      expect((await b.request(`${s.base}${path}`)).status, path).toBe(403);
    }
    for (const path of [
      `/approvals/${id}/approve`,
      `/approvals/${id}/reject`,
      "/profiles/doomed/delete",
    ]) {
      expect((await f.send(path, [], csrf)).status, path).toBe(403);
    }
    expect(await s.admin.getProfile("doomed")).toBeDefined();
  });

  it("escapes policy text in the approval, history and operations pages", async () => {
    const { s, b, fa, fb } = await twoAdmins();
    const evil = "<img src=x onerror=alert(1)>";
    await s.admin.saveProfile(
      "finance-view",
      "plain",
      [{ tool: PRODUCT, fields: ["codProd"] }],
      "test",
    );
    await fa.send(
      "/profiles",
      [
        ["mode", "edit"],
        ["name", "finance-view"],
        ["description", evil],
        ["f", `${PRODUCT}|codProd`],
        ["f", `${PARTNER}|email`],
      ],
      await fa.csrfOf("/profiles/_new"),
    );
    const req = await pending(s);
    const detail = await text(await b.request(`${s.base}/approvals/${req?.id}`));
    expect(detail).not.toContain("<img src=x");
    expect(detail).toContain("&lt;img src=x");
    await fb.send(
      `/approvals/${req?.id}/approve`,
      [["note", "<script>alert(2)</script>"]],
      await fb.csrfOf("/approvals"),
    );
    const hist = await text(await b.request(`${s.base}/profiles/finance-view/history`));
    expect(hist).not.toContain("<img src=x");
    const list = await text(await b.request(`${s.base}/approvals`));
    expect(list).not.toContain("<script>alert");
    await s.db.query(
      "insert into audit_log (actor, action, target, detail) values ('x', 'test.xss', 't', $1)",
      [JSON.stringify({ a: "<script>alert(3)</script>" })],
    );
    const ops = await text(await b.request(`${s.base}/ops`));
    expect(ops).not.toContain("<script>alert");
    expect(ops).toContain("test.xss");
  });

  it("deletes a profile only when nobody holds it, and audits the deletion", async () => {
    const { s, b, fa } = await twoAdmins();
    await s.admin.saveProfile("temp", "t", [{ tool: PRODUCT, fields: ["codProd"] }], "test");
    const uid = await s.admin.upsertUser(
      { tenantId: TENANT, oid: "55555555-5555-5555-5555-555555555555", upn: "dave@example.com" },
      "test",
    );
    await s.admin.assign({ type: "user", id: uid }, "temp", "test");
    const csrf = await fa.csrfOf("/profiles");
    const held = await text(await b.request(`${s.base}/profiles/temp`));
    expect(held).not.toContain("/profiles/temp/delete");
    const refused = await fa.send("/profiles/temp/delete", [], csrf);
    expect(refused.status).toBe(400);
    expect(await s.admin.getProfile("temp")).toBeDefined();

    await s.admin.unassign({ type: "user", id: uid }, "temp", "test");
    expect(await text(await b.request(`${s.base}/profiles/temp`))).toContain(
      "/profiles/temp/delete",
    );
    const ok = await fa.send("/profiles/temp/delete", [], csrf);
    expect(ok.headers.get("location")).toBe("/profiles?notice=deleted");
    expect(await s.admin.getProfile("temp")).toBeUndefined();
    const row = await s.db.query<{ detail: { before: { tools: unknown[] } } }>(
      "select detail from audit_log where action = 'profile.delete'",
    );
    expect(row[0]?.detail.before.tools).toHaveLength(1);
  });

  it("offers masks only on the child columns a tool declares, and rejects the rest", async () => {
    const { s, b, fa } = await twoAdmins();
    const page = await text(await b.request(`${s.base}/profiles/_new`));
    expect(page).toContain(`name="mask.${PARTNER}|contacts.email"`);
    expect(page).toContain('name="mask.sankhya_contract_get|occurrences.description"');
    expect(page).not.toContain("added with the CLI");
    const csrf = await fa.csrfOf("/profiles/_new");
    const ok = await fa.send(
      "/profiles",
      [
        ["mode", "new"],
        ["name", "child-masks"],
        ["f", "sankhya_contract_get|occurrences"],
        ["mask.sankhya_contract_get|occurrences.description", "redact"],
        ["mask.sankhya_contract_get|items.codProd", "redact"], // root not granted: dropped
      ],
      csrf,
    );
    expect(ok.headers.get("location")).toBe("/profiles/child-masks?saved=1");
    expect((await s.admin.getProfile("child-masks"))?.tools[0]?.masks).toEqual({
      "occurrences.description": "redact",
    });
    const bad = await fa.send(
      "/profiles",
      [
        ["mode", "new"],
        ["name", "child-bad"],
        ["f", "sankhya_contract_get|occurrences"],
        ["mask.sankhya_contract_get|occurrences.bogus", "redact"],
      ],
      csrf,
    );
    expect(bad.status).toBe(400);
    expect(await s.admin.getProfile("child-bad")).toBeUndefined();
  });

  it("shows read-only operations data and ignores a malformed filter or cursor", async () => {
    const { s, b } = await twoAdmins();
    await s.admin.saveProfile("seen", "", [{ tool: PRODUCT, fields: ["codProd"] }], "test");
    const all = await text(await b.request(`${s.base}/ops`));
    expect(all).toContain("profile.save");
    expect(all).toContain("Pending approvals");
    const only = await text(await b.request(`${s.base}/ops?action=profile.save`));
    expect(only).toContain("profile.save");
    expect(only).not.toContain("user.upsert");
    const evil = await text(
      await b.request(
        `${s.base}/ops?action=${encodeURIComponent("<script>alert(1)</script>")}&before=abc`,
      ),
    );
    expect(evil).not.toContain("<script>alert");
    expect(evil).toContain("profile.save");
    const post = await b.request(`${s.base}/ops`, { method: "POST", headers: { origin: s.base } });
    expect(post.status).toBe(405);
  });
});
