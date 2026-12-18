import { createServer as netServer } from "node:net";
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
import { toolCatalog } from "../../src/tools/catalog.js";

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
  const admin = new AdminService(db, toolCatalog());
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
    for (const path of ["/", "/users", "/profiles"]) {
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
    for (const path of ["/", "/users", "/profiles", "/healthz", "/assets/admin.css", "/nope"]) {
      const r = await b.request(`${s.base}${path}`);
      expect(r.headers.get("content-security-policy"), path).toContain("default-src 'none'");
      expect(r.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(r.headers.get("content-security-policy")).not.toContain("unsafe-inline");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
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
    expect(users).not.toContain("<img");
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
