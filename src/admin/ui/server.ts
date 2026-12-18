import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { Logger } from "pino";
import { AdminError, type AdminService } from "../service.js";
import type { AdminUiConfig } from "./config.js";
import { LOGO_BLACK, LOGO_WHITE, TOKENS_CSS } from "./brand.js";
import {
  COMPONENTS_CSS,
  FONT_FILES,
  type Viewer,
  esc,
  fontFaces,
  layout,
  richTable,
} from "./html.js";
import {
  FormError,
  MAX_PROFILE_FORM_BYTES,
  accessTable,
  emptyProfile,
  link,
  parseProfileForm,
  profileForm,
  toFormState,
} from "./profiles.js";
import { type OidcClient, isAdmin } from "./oidc.js";
import type { AdminSession, AdminSessions, UiRole } from "./sessions.js";
import {
  MAX_ASSIGN_FORM_BYTES,
  NOTICES,
  assignForm,
  assignedTable,
  statusForm,
} from "./assignments.js";
import {
  ACTION_FILTER,
  MAX_DECISION_FORM_BYTES,
  MAX_NOTE_CHARS,
  approvalDetail,
  approvalList,
  historyPage,
  opsPage,
} from "./approvals.js";
import {
  MAX_TOKEN_FORM_BYTES,
  type TokenRow,
  createTokenForm,
  revealedToken,
  tokenStatus,
  tokenTable,
} from "./tokens.js";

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

async function readForm(req: IncomingMessage, maxBytes = MAX_FORM_BYTES): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBytes) throw new RangeError("form too large");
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

  // Licensed webfonts are never in the repository: serve only the fixed names that exist on disk.
  const fonts = new Map<string, Buffer>();
  if (config.fontsDir) {
    for (const file of Object.keys(FONT_FILES)) {
      const path = join(config.fontsDir, file);
      if (existsSync(path)) fonts.set(file, readFileSync(path));
    }
  }
  const css = `${fontFaces([...fonts.keys()])}\n${TOKENS_CSS}\n${COMPONENTS_CSS}`;
  const assets = new Map<string, { type: string; body: string | Buffer }>([
    ["/assets/admin.css", { type: "text/css; charset=utf-8", body: css }],
    ["/assets/ayko-wordmark-branco.svg", { type: "image/svg+xml", body: LOGO_WHITE }],
    ["/assets/ayko-wordmark-preto.svg", { type: "image/svg+xml", body: LOGO_BLACK }],
    ...[...fonts].map(
      ([file, body]) => [`/assets/fonts/${file}`, { type: "font/woff2", body }] as const,
    ),
  ]);

  const cookie = (name: string, value: string, maxAgeS: number): string =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${String(maxAgeS)}${secure ? "; Secure" : ""}`;

  function headers(type: string, extra: Record<string, string | string[]> = {}) {
    return {
      "content-type": type,
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      // Not "no-referrer": with it browsers send `Origin: null` on form POSTs, which the same-origin
      // check below must (and does) refuse, so every save and the sign-out would fail. "same-origin"
      // sends the real Origin to this site only and nothing at all to anyone else.
      "referrer-policy": "same-origin",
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

  const viewerOf = (s: AdminSession): Viewer => ({
    name: s.name,
    upn: s.upn,
    csrf: s.csrf,
    role: s.role,
    canTokens: s.userId !== undefined,
  });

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
    // Two ways in: an administrator (ADMIN_OIDS / ADMIN_GROUP_IDS), or an active MCP user (an
    // account the Entra sync created) who may only manage their own tokens. Anyone else is denied.
    const tenant = (identity.tenantId ?? config.oidc.tenantId)?.toLowerCase();
    const mcpUser =
      identity.oid && tenant ? await admin.findUserByOid(tenant, identity.oid) : undefined;
    const userId = mcpUser?.status === "active" ? mcpUser.id : undefined;
    const role: UiRole | undefined = isAdmin(identity, config.admins)
      ? "admin"
      : userId
        ? "user"
        : undefined;
    if (!role) {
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
          '<div class="center"><p>Your account is not allowed to use this service.</p></div>',
        ),
        { "set-cookie": clearLogin },
      );
      return;
    }
    const session = await sessions.create(identity, role, userId);
    await admin.recordEvent(`ui:${identity.upn}`, "ui.login", identity.oid ?? identity.subject);
    redirect(res, role === "admin" ? "/" : "/tokens", {
      "set-cookie": [
        clearLogin,
        cookie(SESSION, session.cookie, Math.floor(config.session.maxMs / 1000)),
      ],
    });
  }

  /** Reads a state-changing form once the request is proven to come from this session's own page. */
  async function guardedForm(
    req: IncomingMessage,
    res: ServerResponse,
    session: AdminSession,
    active: string,
    maxBytes: number,
  ): Promise<URLSearchParams | undefined> {
    const form = await readForm(req, maxBytes);
    if (!sameOrigin(req) || !equal(form.get("csrf") ?? "", session.csrf)) {
      html(res, 403, layout("Forbidden", active, viewerOf(session), "<p>Request rejected.</p>"));
      return undefined;
    }
    return form;
  }

  const forbidden = (res: ServerResponse, session: AdminSession): void =>
    html(
      res,
      403,
      layout("Not allowed", "", viewerOf(session), "<p>Your role cannot open this page.</p>"),
    );

  const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

  async function myTokensPage(
    res: ServerResponse,
    session: AdminSession,
    userId: string,
    extra: { status?: number; error?: string; label?: string; notice?: string } = {},
  ): Promise<void> {
    const rows = (await admin.listTokens(userId)) as unknown as TokenRow[];
    const active = rows.filter((r) => tokenStatus(r, now()) === "active").length;
    html(
      res,
      extra.status ?? 200,
      layout(
        "My tokens",
        "/tokens",
        viewerOf(session),
        `${extra.notice ? `<p class="notice ok" role="status">${esc(extra.notice)}</p>` : ""}
<p class="muted">Tokens let your assistant call the MCP server as you, with exactly the access your profiles give you. Each token is shown once, when you create it.</p>
${tokenTable(session.csrf, rows, (id) => `/tokens/${id}/revoke`, now())}
<h2>Create a token</h2>
${createTokenForm(session.csrf, active, extra.label, extra.error)}`,
      ),
    );
  }

  async function createMyToken(
    req: IncomingMessage,
    res: ServerResponse,
    session: AdminSession,
    userId: string,
  ): Promise<void> {
    const form = await guardedForm(req, res, session, "/tokens", MAX_TOKEN_FORM_BYTES);
    if (!form) return;
    const label = (form.get("label") ?? "").trim();
    const rawDays = (form.get("days") ?? "").trim();
    if (!/^\d{1,3}$/.test(rawDays)) {
      await myTokensPage(res, session, userId, {
        status: 400,
        error: "Days must be a whole number.",
        label,
      });
      return;
    }
    try {
      const created = await admin.createToken(userId, label, Number(rawDays), `ui:${session.upn}`);
      // The only place the plaintext exists: this response. Never a redirect, a URL or a log line.
      html(
        res,
        200,
        layout(
          "Token created",
          "/tokens",
          viewerOf(session),
          revealedToken(created.token, label, created.expiresAt),
        ),
      );
    } catch (error) {
      if (!(error instanceof AdminError)) throw error;
      await myTokensPage(res, session, userId, { status: 400, error: error.message, label });
    }
  }

  async function revokeToken(
    req: IncomingMessage,
    res: ServerResponse,
    session: AdminSession,
    owner: string,
    tokenId: string,
    by: "self" | "admin",
  ): Promise<void> {
    const form = await guardedForm(
      req,
      res,
      session,
      by === "self" ? "/tokens" : "/users",
      MAX_TOKEN_FORM_BYTES,
    );
    if (!form) return;
    const done = await admin.revokeUserToken(owner, tokenId, `ui:${session.upn}`, by);
    if (!done) {
      // Same answer for "not yours", "already revoked" and "does not exist": nothing to enumerate.
      html(res, 404, layout("Not found", "", viewerOf(session), "<p>There is no such token.</p>"));
      return;
    }
    redirect(res, by === "self" ? "/tokens?revoked=1" : `/users/${owner}?notice=revoked`);
  }

  /** Assign / unassign a profile, or enable / disable a user. Administrators only, all audited. */
  async function assignmentAction(
    req: IncomingMessage,
    res: ServerResponse,
    session: AdminSession,
    type: "user" | "group",
    id: string,
    verb: string,
  ): Promise<void> {
    const back = type === "user" ? `/users/${id}` : `/groups/${id}`;
    const form = await guardedForm(
      req,
      res,
      session,
      type === "user" ? "/users" : "/groups",
      MAX_ASSIGN_FORM_BYTES,
    );
    if (!form) return;
    const actor = `ui:${session.upn}`;
    try {
      if (verb === "status") {
        const status = form.get("status");
        if (type !== "user" || (status !== "active" && status !== "disabled")) {
          throw new AdminError("Unknown status.");
        }
        await admin.setUserStatusAsAdmin(id, status, actor);
        redirect(res, `${back}?notice=status`);
        return;
      }
      const profile = (form.get("profile") ?? "").trim();
      if (verb === "assign") await admin.assign({ type, id }, profile, actor);
      else await admin.unassign({ type, id }, profile, actor);
      redirect(res, `${back}?notice=${verb === "assign" ? "assigned" : "unassigned"}`);
    } catch (error) {
      if (!(error instanceof AdminError)) throw error;
      html(
        res,
        400,
        layout(
          "Could not save",
          type === "user" ? "/users" : "/groups",
          viewerOf(session),
          `<p class="notice error" role="alert">${esc(error.message)}</p><p class="actions"><a class="btn" href="${esc(back)}">Back</a></p>`,
        ),
      );
    }
  }

  /** Who holds a profile: read-only, so an admin sees the reach of an edit before making it. */
  async function assigneesSection(name: string): Promise<string> {
    const who = await admin.profileAssignees(name);
    const items = [
      ...who.users.map((u) => `<li>${link(`/users/${u.id}`, u.upn).value}</li>`),
      ...who.groups.map((g) => `<li>${link(`/groups/${g}`, `group ${g}`).value}</li>`),
    ];
    return `<h2>Assigned to</h2>${
      items.length === 0
        ? '<p class="muted">Nobody holds this profile yet.</p>'
        : `<ul>${items.join("")}</ul><p class="muted">An edit applies to all of them within seconds.</p>`
    }`;
  }

  const noticeOf = (url: URL): string => {
    const text = NOTICES[url.searchParams.get("notice") ?? ""];
    return text ? `<p class="notice ok" role="status">${esc(text)}</p>` : "";
  };

  async function saveProfile(
    req: IncomingMessage,
    res: ServerResponse,
    session: AdminSession,
  ): Promise<void> {
    const viewer = viewerOf(session);
    const form = await guardedForm(req, res, session, "/profiles", MAX_PROFILE_FORM_BYTES);
    if (!form) return;
    let parsed;
    try {
      parsed = parseProfileForm(form);
    } catch (error) {
      if (!(error instanceof FormError)) throw error;
      html(
        res,
        400,
        layout("Profile", "/profiles", viewer, `<p class="notice error">${esc(error.message)}</p>`),
      );
      return;
    }
    const state = {
      mode: parsed.mode,
      name: parsed.name,
      description: parsed.description,
      tools: parsed.tools,
    };
    const show = (status: number, message: string): void =>
      html(
        res,
        status,
        layout(
          parsed.mode === "edit" ? "Edit profile" : "New profile",
          "/profiles",
          viewer,
          profileForm(session.csrf, state, message),
        ),
      );

    const existing = await admin.getProfile(parsed.name);
    if (parsed.mode === "new" && existing) {
      show(
        409,
        `A profile named "${parsed.name}" already exists. Open it from the list to edit it.`,
      );
      return;
    }
    if (parsed.mode === "edit" && !existing) {
      show(404, `There is no profile named "${parsed.name}".`);
      return;
    }
    let held: boolean;
    try {
      const result = await admin.submitProfileChange(
        parsed.name,
        parsed.description,
        parsed.tools,
        `ui:${session.upn}`,
        session.subject,
      );
      held = !result.applied;
    } catch (error) {
      if (!(error instanceof AdminError)) throw error;
      show(400, error.message);
      return;
    }
    redirect(
      res,
      held ? "/approvals?notice=held" : `/profiles/${encodeURIComponent(parsed.name)}?saved=1`,
    );
  }

  /** Approve, reject or withdraw a held change. The service enforces approver != requester. */
  async function decideAction(
    req: IncomingMessage,
    res: ServerResponse,
    session: AdminSession,
    id: string,
    verb: string,
  ): Promise<void> {
    const form = await guardedForm(req, res, session, "/approvals", MAX_DECISION_FORM_BYTES);
    if (!form) return;
    const note = (form.get("note") ?? "").trim().slice(0, MAX_NOTE_CHARS);
    const decision = verb === "approve" ? "approve" : "reject";
    try {
      const before = await admin.getChangeRequest(id);
      await admin.decideChangeRequest(id, decision, `ui:${session.upn}`, session.subject, note);
      const own = before?.requestedSubject === session.subject;
      redirect(
        res,
        `/approvals?notice=${decision === "approve" ? "approved" : own ? "withdrawn" : "rejected"}`,
      );
    } catch (error) {
      if (!(error instanceof AdminError)) throw error;
      html(
        res,
        400,
        layout(
          "Could not decide",
          "/approvals",
          viewerOf(session),
          `<p class="notice error" role="alert">${esc(error.message)}</p><p class="actions"><a class="btn" href="/approvals">Back</a></p>`,
        ),
      );
    }
  }

  async function deleteProfileAction(
    req: IncomingMessage,
    res: ServerResponse,
    session: AdminSession,
    name: string,
  ): Promise<void> {
    const form = await guardedForm(req, res, session, "/profiles", MAX_TOKEN_FORM_BYTES);
    if (!form) return;
    try {
      await admin.deleteProfile(name, `ui:${session.upn}`);
      redirect(res, "/profiles?notice=deleted");
    } catch (error) {
      if (!(error instanceof AdminError)) throw error;
      html(
        res,
        400,
        layout(
          "Could not delete",
          "/profiles",
          viewerOf(session),
          `<p class="notice error" role="alert">${esc(error.message)}</p><p class="actions"><a class="btn" href="/profiles/${esc(encodeURIComponent(name))}">Back</a></p>`,
        ),
      );
    }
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
    const asset = method === "GET" ? assets.get(path) : undefined;
    if (asset) {
      res.writeHead(200, headers(asset.type, { "cache-control": "private, max-age=3600" }));
      res.end(asset.body);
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

    // Everything below needs a session. State-changing page routes are an explicit list; any other
    // verb or path is refused before the session is even looked at.
    const post =
      method === "POST"
        ? (/^\/(profiles|tokens)$/.exec(path) ??
          new RegExp(`^/tokens/(${UUID})/revoke$`).exec(path) ??
          new RegExp(`^/users/(${UUID})/tokens/(${UUID})/revoke$`).exec(path) ??
          new RegExp(`^/users/(${UUID})/revoke-all$`).exec(path) ??
          new RegExp(`^/users/(${UUID})/(assign|unassign|status)$`).exec(path) ??
          new RegExp(`^/groups/(${UUID})/(assign|unassign)$`).exec(path) ??
          new RegExp(`^/approvals/(${UUID})/(approve|reject)$`).exec(path) ??
          /^\/profiles\/([a-z0-9][a-z0-9-]{1,62})\/delete$/.exec(path))
        : null;
    if (method !== "GET" && !post) {
      res.writeHead(405, headers("text/plain; charset=utf-8", { allow: "GET" }));
      res.end("method not allowed");
      return;
    }
    const session = await currentSession(req);
    if (!session) {
      if (post) notice(res, 401, "Signed out", "Your session has ended. Sign in again.");
      else redirect(res, "/auth/login");
      return;
    }
    const viewer = viewerOf(session);

    if (post) {
      const isAdminRole = session.role === "admin";
      if (path === "/profiles") {
        if (!isAdminRole) forbidden(res, session);
        else await saveProfile(req, res, session);
      } else if (path === "/tokens") {
        if (!session.userId) forbidden(res, session);
        else await createMyToken(req, res, session, session.userId);
      } else if (path.startsWith("/tokens/")) {
        if (!session.userId) forbidden(res, session);
        else await revokeToken(req, res, session, session.userId, post[1] as string, "self");
      } else if (!isAdminRole) {
        forbidden(res, session);
      } else if (path.startsWith("/approvals/")) {
        await decideAction(req, res, session, post[1] as string, post[2] as string);
      } else if (path.endsWith("/delete")) {
        await deleteProfileAction(req, res, session, post[1] as string);
      } else if (/\/(assign|unassign|status)$/.test(path)) {
        await assignmentAction(
          req,
          res,
          session,
          path.startsWith("/groups/") ? "group" : "user",
          post[1] as string,
          post[2] as string,
        );
      } else if (path.endsWith("/revoke-all")) {
        const form = await guardedForm(req, res, session, "/users", MAX_TOKEN_FORM_BYTES);
        if (!form) return;
        await admin.revokeAllTokens(post[1] as string, `ui:${session.upn}`);
        redirect(res, `/users/${post[1] as string}?notice=revoked`);
      } else {
        await revokeToken(req, res, session, post[1] as string, post[2] as string, "admin");
      }
      return;
    }

    // Reading pages: "My tokens" for anyone with an MCP user, everything else for admins only.
    if (path === "/tokens") {
      if (!session.userId) {
        html(
          res,
          200,
          layout(
            "My tokens",
            "/tokens",
            viewer,
            '<p class="notice">Your account is not an MCP user yet: it appears here after the directory sync includes you.</p>',
          ),
        );
        return;
      }
      await myTokensPage(res, session, session.userId, {
        ...(url.searchParams.get("revoked") === "1" ? { notice: "Token revoked." } : {}),
      });
      return;
    }
    if (session.role !== "admin") {
      if (path === "/") redirect(res, "/tokens");
      else forbidden(res, session);
      return;
    }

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
<p class="muted">Signed in as ${esc(session.upn)}.</p>`,
        ),
      );
      return;
    }
    const userMatch =
      /^\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(path);
    if (userMatch) {
      const access = await admin.userAccess(userMatch[1] as string);
      if (!access) {
        html(res, 404, layout("Not found", "/users", viewer, "<p>There is no such user.</p>"));
        return;
      }
      html(
        res,
        200,
        layout(
          access.displayName ?? access.upn,
          "/users",
          viewer,
          `${noticeOf(url)}<p class="muted">${esc(access.upn)} · ${access.status === "disabled" ? `disabled (${esc(access.disabledReason ?? "?")})` : "active"}</p>
${statusForm(session.csrf, `/users/${access.id}/status`, access)}
<h2>Profiles</h2>
${assignedTable(
  session.csrf,
  access.profiles.map((p) => ({
    name: p.name,
    note: p.via === "group" ? `through group ${p.subject}` : "directly",
    ...(p.via === "user" ? { removeAction: `/users/${access.id}/unassign` } : {}),
  })),
  (name) => link(`/profiles/${encodeURIComponent(name)}`, name),
)}
${assignForm(
  session.csrf,
  `/users/${access.id}/assign`,
  ((await admin.listProfiles()) as { name: string }[])
    .map((p) => p.name)
    .filter((n) => !access.profiles.some((p) => p.name === n && p.via === "user")),
)}
<h2>Tokens</h2>
${tokenTable(session.csrf, (await admin.listTokens(access.id)) as unknown as TokenRow[], (id) => `/users/${access.id}/tokens/${id}/revoke`, now())}
<form method="post" action="/users/${esc(access.id)}/revoke-all"><input type="hidden" name="csrf" value="${esc(session.csrf)}"><button type="submit" class="btn">Revoke all tokens of this user</button></form>
<h2>Effective access</h2>
<p class="muted">What this user receives on /mcp right now: the union of fields, the smallest record limit and the strictest mask.</p>
${accessTable(access.grants)}
<p class="actions"><a class="btn" href="/users">Back to users</a></p>`,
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
          richTable(
            ["User", "Name", "Status", "Groups", "Active tokens"],
            rows.map((r) => [
              typeof r["id"] === "string" ? link(`/users/${r["id"]}`, String(r["upn"])) : r["upn"],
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
    const groupMatch = new RegExp(`^/groups/(${UUID})$`).exec(path);
    if (groupMatch) {
      const gid = groupMatch[1] as string;
      const assigned = await admin.assignedProfiles({ type: "group", id: gid });
      const members = await admin.groupMembers(gid);
      html(
        res,
        200,
        layout(
          "Group",
          "/groups",
          viewer,
          `${noticeOf(url)}<p class="muted"><code>${esc(gid)}</code> · ${esc(members)} synced member${members === 1 ? "" : "s"}</p>
<p class="muted">Every member receives these profiles in addition to their own: the union of fields, the smallest record limit and the strictest mask.</p>
<h2>Profiles</h2>
${assignedTable(
  session.csrf,
  assigned.map((name) => ({ name, note: "to the group", removeAction: `/groups/${gid}/unassign` })),
  (name) => link(`/profiles/${encodeURIComponent(name)}`, name),
)}
${assignForm(
  session.csrf,
  `/groups/${gid}/assign`,
  ((await admin.listProfiles()) as { name: string }[])
    .map((p) => p.name)
    .filter((n) => !assigned.includes(n)),
)}
<p class="actions"><a class="btn" href="/groups">Back to groups</a></p>`,
        ),
      );
      return;
    }
    if (path === "/groups") {
      const open = (url.searchParams.get("open") ?? "").trim().toLowerCase();
      if (open && new RegExp(`^${UUID}$`).test(open)) {
        redirect(res, `/groups/${open}`);
        return;
      }
      const rows = await admin.listGroups();
      html(
        res,
        open ? 400 : 200,
        layout(
          "Groups",
          "/groups",
          viewer,
          `${open ? '<p class="notice error" role="alert">A group id is an Entra object id (a GUID).</p>' : ""}
<p class="muted">Groups come from the Entra sync. Open one to give all its members a profile.</p>
${richTable(
  ["Group", "Members", "Profiles"],
  rows.map((r) => [
    typeof r["group_id"] === "string" ? link(`/groups/${r["group_id"]}`, r["group_id"]) : "",
    r["members"],
    r["profiles"],
  ]),
)}
<h2>Open a group by id</h2>
<form method="get" action="/groups" class="inline">
<label for="open-group" class="visually-hidden">Entra group id</label>
<input type="text" id="open-group" name="open" maxlength="36" placeholder="00000000-0000-0000-0000-000000000000" autocomplete="off" required>
<button type="submit" class="btn">Open</button>
</form>`,
        ),
      );
      return;
    }
    if (path === "/approvals") {
      const all = await admin.listChangeRequests("all", 100);
      const pending = all.filter((r) => r.status === "pending");
      const decided = all.filter((r) => r.status !== "pending").slice(0, 20);
      html(
        res,
        200,
        layout(
          "Approvals",
          "/approvals",
          viewer,
          `${noticeOf(url)}<p class="muted">Changes that grant personal or financial data, weaken a mask or raise a record limit wait here for a second administrator.</p>
<h2>Pending</h2>${approvalList(pending)}<h2>Recently decided</h2>${approvalList(decided)}`,
        ),
      );
      return;
    }
    const approvalMatch = new RegExp(`^/approvals/(${UUID})$`).exec(path);
    if (approvalMatch) {
      const request = await admin.getChangeRequest(approvalMatch[1] as string);
      if (!request) {
        html(
          res,
          404,
          layout("Not found", "/approvals", viewer, "<p>There is no such request.</p>"),
        );
        return;
      }
      const current = await admin.getProfile(request.profileName);
      const stale = request.status === "pending" ? await admin.isStale(request) : false;
      html(
        res,
        200,
        layout(
          "Approval",
          "/approvals",
          viewer,
          approvalDetail(session.csrf, request, current, session.subject, stale),
        ),
      );
      return;
    }
    const historyMatch = /^\/profiles\/([a-z0-9][a-z0-9-]{1,62})\/history$/.exec(path);
    if (historyMatch) {
      const name = historyMatch[1] as string;
      html(
        res,
        200,
        layout(
          "Profile history",
          "/profiles",
          viewer,
          historyPage(name, await admin.profileHistory(name)),
        ),
      );
      return;
    }
    if (path === "/ops") {
      const raw = url.searchParams.get("action") ?? "";
      const filter = raw !== "" && ACTION_FILTER.test(raw) ? raw : undefined;
      const beforeRaw = url.searchParams.get("before") ?? "";
      const before = /^\d{1,15}$/.test(beforeRaw) ? Number(beforeRaw) : undefined;
      const page = 50;
      const rows = await admin.recentAudit({
        ...(filter ? { action: filter } : {}),
        ...(before !== undefined ? { before } : {}),
        limit: page + 1,
      });
      const more = rows.length > page;
      const shown = rows.slice(0, page);
      const last = shown[shown.length - 1];
      html(
        res,
        200,
        layout(
          "Operations",
          "/ops",
          viewer,
          opsPage(await admin.opsSummary(), shown, filter, more && last ? last.id : undefined),
        ),
      );
      return;
    }
    if (path === "/profiles/_new") {
      html(
        res,
        200,
        layout("New profile", "/profiles", viewer, profileForm(session.csrf, emptyProfile())),
      );
      return;
    }
    const profileMatch = /^\/profiles\/([a-z0-9][a-z0-9-]{1,62})$/.exec(path);
    if (profileMatch) {
      const profile = await admin.getProfile(profileMatch[1] as string);
      if (!profile) {
        html(
          res,
          404,
          layout("Not found", "/profiles", viewer, "<p>There is no such profile.</p>"),
        );
        return;
      }
      const saved =
        url.searchParams.get("saved") === "1"
          ? '<p class="notice ok" role="status">Profile saved.</p>'
          : noticeOf(url);
      const pendingChange = await admin.pendingChangeFor(profile.name);
      const who = await admin.profileAssignees(profile.name);
      const pendingNote = pendingChange
        ? `<p class="notice" role="status">A change by ${esc(pendingChange.requestedBy)} is waiting for approval. ${link(`/approvals/${pendingChange.id}`, "Review it").value}. Saving is disabled until it is decided.</p>`
        : "";
      html(
        res,
        200,
        layout(
          "Edit profile",
          "/profiles",
          viewer,
          saved +
            pendingNote +
            profileForm(session.csrf, toFormState(profile), undefined, {
              pending: pendingChange !== undefined,
              assigned: who.users.length + who.groups.length > 0,
            }) +
            (await assigneesSection(profile.name)),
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
          `${noticeOf(url)}<p class="actions"><a class="btn primary" href="/profiles/_new">New profile</a></p>
${richTable(
  ["Profile", "Description", "Tools", "Assignments", "Updated by"],
  rows.map((r) => [
    typeof r["name"] === "string"
      ? link(`/profiles/${encodeURIComponent(r["name"])}`, r["name"])
      : r["name"],
    r["description"],
    r["tools"],
    r["assignments"],
    r["updated_by"],
  ]),
)}`,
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
