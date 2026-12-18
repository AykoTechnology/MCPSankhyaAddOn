import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { AdminUiConfig } from "./config.js";

export class OidcError extends Error {}

export interface OidcIdentity {
  subject: string;
  oid: string | undefined;
  tenantId: string | undefined;
  upn: string;
  name: string;
  groups: string[];
}

interface Discovery {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

const TIMEOUT_MS = 5000;
const DISCOVERY_TTL_MS = 3_600_000;

export const newVerifier = (): string => randomBytes(32).toString("base64url");
export const challengeFor = (verifier: string): string =>
  createHash("sha256").update(verifier).digest("base64url");

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * OpenID Connect authorization-code flow with PKCE for the management UI. Only the id_token is
 * used (identity); no access token is kept or sent anywhere. Everything the identity provider
 * tells us is checked: the discovery document, the signature, issuer, audience, expiry and nonce.
 */
export class OidcClient {
  private discovery: { value: Discovery; at: number } | undefined;
  private jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

  constructor(
    private readonly cfg: AdminUiConfig["oidc"],
    private readonly now: () => number = Date.now,
  ) {}

  private async discover(): Promise<Discovery> {
    if (this.discovery && this.now() - this.discovery.at < DISCOVERY_TTL_MS) {
      return this.discovery.value;
    }
    const url = `${this.cfg.issuer}/.well-known/openid-configuration`;
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new OidcError(`discovery failed (http ${String(res.status)})`);
    const doc = (await res.json()) as Record<string, unknown>;
    // The document must describe THIS issuer, and every endpoint must live on its origin: a
    // tampered or mistaken document cannot redirect the code or the secret elsewhere.
    if (text(doc["issuer"]).replace(/\/+$/, "") !== this.cfg.issuer) {
      throw new OidcError("discovery issuer mismatch");
    }
    const origin = new URL(this.cfg.issuer).origin;
    const value: Discovery = {
      authorization_endpoint: text(doc["authorization_endpoint"]),
      token_endpoint: text(doc["token_endpoint"]),
      jwks_uri: text(doc["jwks_uri"]),
    };
    for (const endpoint of [value.authorization_endpoint, value.token_endpoint, value.jwks_uri]) {
      let parsed: URL;
      try {
        parsed = new URL(endpoint);
      } catch {
        throw new OidcError("discovery endpoint is not a URL");
      }
      if (parsed.origin !== origin) throw new OidcError("discovery endpoint on another origin");
    }
    this.discovery = { value, at: this.now() };
    this.jwks = createRemoteJWKSet(new URL(value.jwks_uri), { timeoutDuration: TIMEOUT_MS });
    return value;
  }

  async authorizationUrl(params: { state: string; nonce: string; verifier: string }): Promise<URL> {
    const { authorization_endpoint } = await this.discover();
    const url = new URL(authorization_endpoint);
    url.search = new URLSearchParams({
      client_id: this.cfg.clientId,
      response_type: "code",
      redirect_uri: this.cfg.redirectUri,
      response_mode: "query",
      scope: "openid profile email",
      state: params.state,
      nonce: params.nonce,
      code_challenge: challengeFor(params.verifier),
      code_challenge_method: "S256",
    }).toString();
    return url;
  }

  async exchange(params: { code: string; verifier: string; nonce: string }): Promise<OidcIdentity> {
    const { token_endpoint } = await this.discover();
    const res = await fetch(token_endpoint, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: params.code,
        redirect_uri: this.cfg.redirectUri,
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret,
        code_verifier: params.verifier,
      }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    // Never include the response body in errors: it can echo request parameters.
    if (!res.ok)
      throw new OidcError(`token endpoint refused the code (http ${String(res.status)})`);
    const body = (await res.json()) as Record<string, unknown>;
    const idToken = text(body["id_token"]);
    if (!idToken || !this.jwks) throw new OidcError("no id_token in the token response");

    let claims: Record<string, unknown>;
    try {
      ({ payload: claims } = await jwtVerify(idToken, this.jwks, {
        issuer: this.cfg.issuer,
        audience: this.cfg.clientId,
        algorithms: ["RS256"],
        clockTolerance: 60,
      }));
    } catch (error) {
      throw new OidcError(`id_token rejected (${error instanceof Error ? error.name : "error"})`);
    }
    if (claims["nonce"] !== params.nonce) throw new OidcError("id_token nonce mismatch");

    const tid = text(claims["tid"]).toLowerCase() || undefined;
    if (this.cfg.tenantId && tid !== this.cfg.tenantId) throw new OidcError("tenant mismatch");
    const subject = text(claims["sub"]);
    if (!subject) throw new OidcError("id_token has no subject");
    const upn =
      text(claims["preferred_username"]) || text(claims["upn"]) || text(claims["email"]) || subject;
    const groups = Array.isArray(claims["groups"])
      ? claims["groups"]
          .filter((g): g is string => typeof g === "string")
          .map((g) => g.toLowerCase())
      : [];
    return {
      subject,
      oid: text(claims["oid"]).toLowerCase() || undefined,
      tenantId: tid,
      upn,
      name: text(claims["name"]),
      groups,
    };
  }
}

/** Authorization is a separate decision from authentication: only configured admins get in. */
export function isAdmin(identity: OidcIdentity, admins: AdminUiConfig["admins"]): boolean {
  if (identity.oid && admins.oids.includes(identity.oid)) return true;
  return identity.groups.some((g) => admins.groupIds.includes(g));
}
