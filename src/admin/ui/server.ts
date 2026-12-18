import { timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { Logger } from "pino";
import type { AdminService } from "../service.js";
import type { AdminUiConfig } from "./config.js";
import { CSS, type Viewer, esc, layout, table } from "./html.js";
import { type OidcClient, isAdmin } from "./oidc.js";
import type { AdminSession, AdminSessions } from "./sessions.js";

const MAX_FORM_BYTES = 4096;
const LOGIN_COOKIE_TTL_S = 600;
const AUTH_LIMIT_PER_MINUTE = 120;
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export interface AdminUiDeps {
  config: AdminUiConfig;
  admin: AdminService;
  oidc: OidcClient;
  sessions: AdminSessions;
  logger: Logger;
  now?: () => number;
}

const equal = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function parseCookies(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return out;
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_FORM_BYTES) throw new RangeError("form too large");
    chunks.push(buf);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

/**
 * The management UI: its own process and port, separate from the data plane (/mcp). Server-side
 * HTML only; no inline script or style, so the CSP forbids both. Every state-changing request
 * needs a same-origin Origin and a per-session CSRF token.
 */
export function createAdminUiServer(deps: AdminUiDeps): Server {
  const { config, admin, oidc, sessions, logger } = deps;
  const secure = config.secureCookies;
  const SESSION = `${secure ? "__Host-" : ""}mcp_admin_session`;
  const LOGIN = `${secure ? "__Host-" : ""}mcp_admin_login`;
  const origin = config.publicUrl.origin;
  const now = deps.now ?? Date.now;
  let window = { start: 0, count: 0 };

  const cookie = (name: string, value: string, maxAgeS: number): string =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${String(maxAgeS)}${secure ? "; Secure" : ""}`;

  function headers(type: string, extra: Record<string, string | string[]> = {}) {
    return {
      "content-type": type,
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cross-origin-opener-policy": "same-origin",
      "cross-origin-resource-policy": "same-origin",
      "permissions-policy": "geolocation=(), camera=(), microphone=()",
      ...(secure ? { "strict-transport-security": "max-age=31536000; includeSubDomains" } : {}),
      ...extra,
    };
  }

  const html = (
    res: ServerResponse,
    status: number,
    body: string,
    extra: Record<string, string | string[]> = {},
  ): void => {
    res.writeHead(status, headers("text/html; charset=utf-8", extra));
    res.end(body);
  };

  const redirect = (
    res: ServerResponse,
    to: string,
    extra: Record<string, string | string[]> = {},
  ) => {
    res.writeHead(302, headers("text/plain; charset=utf-8", { location: to, ...extra }));
    res.end();
  };

  const notice = (res: ServerResponse, status: number, title: string, message: string): void => {
    html(
      res,
      status,
      layout(
        title,
        "",
        undefined,
        `<div class="center"><p>${esc(message)}</p><p><a class="btn primary" href="/auth/login">Sign in</a></p></div>`,
      ),
    );
  };

  function hostAllowed(req: IncomingMessage): boolean {
    const host = req.headers.host;
    if (!host) return false;
    const name = host.toLowerCase();
    const bare = host.startsWith("[")
      ? host.slice(1, host.indexOf("]"))
      : (host.split(":")[0] ?? "");
    return config.allowedHosts.includes(name) || (config.env === "dev" && LOOPBACK.has(bare));
  }

  /** State-changing requests: same origin (browsers always send Origin on POST) + CSRF token. */
  function sameOrigin(req: IncomingMessage): boolean {
    const o = req.headers.origin;
    if (o !== undefined) return o === origin;
    const site = req.headers["sec-fetch-site"];
    return site === "same-origin";
  }

  function limited(): boolean {
    const t = now();
    if (t - window.start > 60_000) window = { start: t, count: 0 };
    window.count += 1;
    return window.count > AUTH_LIMIT_PER_MINUTE;
  }

  async function currentSession(req: IncomingMessage): Promise<AdminSession | undefined> {
    const value = parseCookies(req.headers.cookie).get(SESSION);
    return value ? sessions.lookup(value) : undefined;
  }

  const viewerOf = (s: AdminSession): Viewer => ({ name: s.name, upn: s.upn, csrf: s.csrf });

  async function callback(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const clearLogin = cookie(LOGIN, "", 0);
    const fail = (status: number, message: string): void => {
      html(
        res,
        status,
        layout(
          "Sign-in failed",
          "",
          undefined,
          `<div class="center"><p>${esc(message)}</p><p><a class="btn primary" href="/auth/login">Try again</a></p></div>`,
        ),
        { "set-cookie": clearLogin },
      );
    };

    if (url.searchParams.get("error")) {
      logger.warn(
        { reason: url.searchParams.get("error")?.slice(0, 40) },
        "admin sign-in refused by IdP",
      );
      fail(400, "Sign-in was cancelled or refused by the identity provider.");
      return;
    }
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const bound = parseCookies(req.headers.cookie).get(LOGIN) ?? "";
    // The state must come back in the same browser that started the sign-in (login CSRF).
    if (!state || !code || !bound || !equal(state, bound)) {
      fail(400, "The sign-in request is invalid or has expired.");
      return;
    }
    const login = await sessions.consumeLogin(state);
    if (!login) {
      fail(400, "The sign-in request is invalid or has expired.");
      return;
    }

    let identity;
    try {
      identity = await oidc.exchange({ code, verifier: login.verifier, nonce: login.nonce });
    } catch (error) {
      logger.warn(
        { reason: error instanceof Error ? error.message : "error" },
        "admin sign-in failed",
      );
      fail(401, "Sign-in could not be verified.");
      return;
    }
    if (!isAdmin(identity, config.admins)) {
      await admin.recordEvent(
        `ui:${identity.upn}`,
        "ui.login_denied",
        identity.oid ?? identity.subject,
      );
      html(
        res,
        403,
        layout(
          "Access denied",
          "",
          undefined,
          '<div class="center"><p>Your account is not allowed to manage this service.</p></div>',
        ),
        { "set-cookie": clearLogin },
      );
      return;
    }
    const session = await sessions.create(identity);
    await admin.recordEvent(`ui:${identity.upn}`, "ui.login", identity.oid ?? identity.subject);
    redirect(res, "/", {
      "set-cookie": [
        clearLogin,
        cookie(SESSION, session.cookie, Math.floor(config.session.maxMs / 1000)),
      ],
    });
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!hostAllowed(req)) {
      res.writeHead(403, headers("text/plain; charset=utf-8"));
      res.end("forbidden");
      return;
    }
    const url = new URL(req.url ?? "/", origin);
    const path = url.pathname;
    const method = req.method ?? "GET";

    if (path === "/healthz" && method === "GET") {
      res.writeHead(200, headers("application/json"));
      res.end('{"status":"ok"}');
      return;
    }
    if (path === "/assets/admin.css" && method === "GET") {
      res.writeHead(200, headers("text/css; charset=utf-8"));
      res.end(CSS);
      return;
    }

    if (path.startsWith("/auth/")) {
      if (limited()) {
        res.writeHead(429, headers("text/plain; charset=utf-8", { "retry-after": "60" }));
        res.end("too many requests");
        return;
      }
      if (path === "/auth/login" && method === "GET") {
        const login = await sessions.beginLogin();
        const target = await oidc.authorizationUrl(login);
        redirect(res, target.toString(), {
          "set-cookie": cookie(LOGIN, login.state, LOGIN_COOKIE_TTL_S),
        });
        return;
      }
      if (path === "/auth/callback" && method === "GET") {
        await callback(req, res, url);
        return;
      }
      if (path === "/auth/logout" && method === "POST") {
        const session = await currentSession(req);
        if (!session) {
          notice(res, 401, "Signed out", "You are not signed in.");
          return;
        }
        const form = await readForm(req);
        if (!sameOrigin(req) || !equal(form.get("csrf") ?? "", session.csrf)) {
          html(res, 403, layout("Forbidden", "", viewerOf(session), "<p>Request rejected.</p>"));
          return;
        }
        await sessions.destroy(parseCookies(req.headers.cookie).get(SESSION) ?? "");
        await admin.recordEvent(`ui:${session.upn}`, "ui.logout", session.subject);
        html(
          res,
          200,
          layout(
            "Signed out",
            "",
            undefined,
            '<div class="center"><p>You have been signed out.</p><p><a class="btn primary" href="/auth/login">Sign in again</a></p></div>',
          ),
          { "set-cookie": cookie(SESSION, "", 0) },
        );
        return;
      }
      res.writeHead(
        method === "GET" || method === "POST" ? 404 : 405,
        headers("text/plain; charset=utf-8"),
      );
      res.end("not found");
      return;
    }

    // Everything below needs a signed-in admin.
    if (method !== "GET") {
      res.writeHead(405, headers("text/plain; charset=utf-8", { allow: "GET" }));
      res.end("method not allowed");
      return;
    }
    const session = await currentSession(req);
    if (!session) {
      redirect(res, "/auth/login");
      return;
    }
    const viewer = viewerOf(session);

    if (path === "/") {
      const o = await admin.overview();
      const card = (label: string, value: number | undefined): string =>
        `<div class="card"><b>${esc(value ?? 0)}</b>${esc(label)}</div>`;
      html(
        res,
        200,
        layout(
          "Overview",
          "/",
          viewer,
          `<div class="cards">${card("Users", o["users"])}${card("Active users", o["active_users"])}${card("Profiles", o["profiles"])}${card("Active tokens", o["active_tokens"])}</div>
<p class="muted">Signed in as ${esc(session.upn)}. This first release is read-only; profile and token management arrive next.</p>`,
        ),
      );
      return;
    }
    if (path === "/users") {
      const rows = await admin.listUsers();
      html(
        res,
        200,
        layout(
          "Users",
          "/users",
          viewer,
          table(
            ["User", "Name", "Status", "Groups", "Active tokens"],
            rows.map((r) => [
              r["upn"],
              r["display_name"] ?? "",
              r["status"] === "disabled"
                ? `disabled (${typeof r["disabled_reason"] === "string" ? r["disabled_reason"] : "?"})`
                : "active",
              r["groups"],
              r["active_tokens"],
            ]),
          ),
        ),
      );
      return;
    }
    if (path === "/profiles") {
      const rows = await admin.listProfiles();
      html(
        res,
        200,
        layout(
          "Profiles",
          "/profiles",
          viewer,
          table(
            ["Profile", "Description", "Tools", "Assignments", "Updated by"],
            rows.map((r) => [
              r["name"],
              r["description"],
              r["tools"],
              r["assignments"],
              r["updated_by"],
            ]),
          ),
        ),
      );
      return;
    }
    html(res, 404, layout("Not found", "", viewer, "<p>There is nothing here.</p>"));
  }

  return createServer((req, res) => {
    route(req, res).catch((error: unknown) => {
      if (res.headersSent) return;
      if (error instanceof RangeError) {
        res.writeHead(413, headers("text/plain; charset=utf-8"));
        res.end("too large");
        return;
      }
      logger.error(
        { err: error instanceof Error ? error.message : "unknown" },
        "admin UI request failed",
      );
      res.writeHead(500, headers("text/plain; charset=utf-8"));
      res.end("internal error");
    });
  });
}
