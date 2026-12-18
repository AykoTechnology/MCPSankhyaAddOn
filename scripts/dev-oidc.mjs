// Local OpenID Connect issuer for DEVELOPMENT AND TESTS ONLY. It signs in whoever `identity` says,
// with no password and no consent, so it must never be reachable from anywhere but loopback.
//
//   node scripts/dev-oidc.mjs            # listens on 127.0.0.1:9099
//
// Point the admin UI at it with ADMIN_OIDC_ISSUER=http://127.0.0.1:9099 and MCP_ENV=dev.
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

const b64url = (buf) => Buffer.from(buf).toString("base64url");

/**
 * @param {{ port?: number, clientId: string, clientSecret: string, identity: object,
 *           tamper?: string }} options
 *   tamper: nonce | aud | iss | exp | sig | tid | none — makes the id_token wrong in one way, to
 *   prove the relying party rejects it.
 */
export async function startDevIssuer(options) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "dev-1", alg: "RS256", use: "sig" };
  const codes = new Map();
  const state = { identity: options.identity, tamper: options.tamper ?? "none", tokenRequests: 0 };
  let base = "";

  const json = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, base || "http://x");
    if (url.pathname === "/.well-known/openid-configuration") {
      const issuer = state.tamper === "discovery-issuer" ? "https://evil.example" : base;
      return json(res, 200, {
        issuer,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint:
          state.tamper === "discovery-origin" ? "https://evil.example/token" : `${base}/token`,
        jwks_uri: `${base}/jwks`,
      });
    }
    if (url.pathname === "/jwks") return json(res, 200, { keys: [jwk] });
    if (url.pathname === "/authorize") {
      const q = url.searchParams;
      if (q.get("client_id") !== options.clientId || q.get("code_challenge_method") !== "S256") {
        return json(res, 400, { error: "invalid_request" });
      }
      const code = b64url(randomBytes(16));
      codes.set(code, {
        nonce: q.get("nonce"),
        challenge: q.get("code_challenge"),
        redirectUri: q.get("redirect_uri"),
      });
      const back = new URL(q.get("redirect_uri"));
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state"));
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      state.tokenRequests += 1;
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const form = new URLSearchParams(raw);
      const entry = codes.get(form.get("code"));
      codes.delete(form.get("code")); // single use
      const verifierOk =
        entry &&
        createHash("sha256")
          .update(form.get("code_verifier") ?? "")
          .digest("base64url") === entry.challenge;
      if (
        !entry ||
        !verifierOk ||
        form.get("client_id") !== options.clientId ||
        form.get("client_secret") !== options.clientSecret ||
        form.get("redirect_uri") !== entry.redirectUri
      ) {
        return json(res, 400, { error: "invalid_grant" });
      }
      const t = state.tamper;
      const id = state.identity;
      const now = Math.floor(Date.now() / 1000);
      let jwt = new SignJWT({
        nonce: t === "nonce" ? "not-the-nonce" : entry.nonce,
        oid: id.oid,
        tid: t === "tid" ? "99999999-9999-9999-9999-999999999999" : id.tid,
        preferred_username: id.upn,
        name: id.name,
        groups: id.groups,
      })
        .setProtectedHeader({ alg: "RS256", kid: "dev-1" })
        .setSubject(id.sub ?? id.oid)
        .setIssuer(t === "iss" ? "https://evil.example" : base)
        .setAudience(t === "aud" ? "someone-else" : options.clientId)
        .setIssuedAt(now)
        .setExpirationTime(t === "exp" ? now - 3600 : now + 300);
      let idToken = await jwt.sign(privateKey);
      if (t === "sig") idToken = `${idToken.slice(0, -4)}AAAA`;
      return json(res, 200, { id_token: idToken, token_type: "Bearer", access_token: "unused" });
    }
    return json(res, 404, { error: "not_found" });
  });

  await new Promise((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    issuer: base,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const oid = process.env.DEV_OIDC_OID ?? "11111111-1111-1111-1111-111111111111";
  const issuer = await startDevIssuer({
    port: Number(process.env.DEV_OIDC_PORT ?? 9099),
    clientId: process.env.DEV_OIDC_CLIENT_ID ?? "dev-admin-ui",
    clientSecret: process.env.DEV_OIDC_CLIENT_SECRET ?? "dev-secret-not-for-prod",
    identity: {
      oid,
      tid: "22222222-2222-2222-2222-222222222222",
      upn: process.env.DEV_OIDC_UPN ?? "dev.admin@example.com",
      name: process.env.DEV_OIDC_NAME ?? "Dev Admin",
      groups: [],
    },
  });
  console.log(`dev OIDC issuer at ${issuer.issuer} — signs in ${oid} with no password. DEV ONLY.`);
}
