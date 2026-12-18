import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AdminError } from "../../src/admin/service.js";
import { AuthService } from "../../src/auth/auth-service.js";
import type { Db } from "../../src/db/db.js";
import { generateToken, hashToken, looksLikeToken } from "../../src/auth/tokens.js";
import { createHttpServer } from "../../src/http.js";
import { toolCatalog } from "../../src/tools/catalog.js";
import { makeAuthApp } from "../helpers.js";

const TOOL = "sankhya_product_get";
const ALL = ["codProd", "description", "reference", "active"];
const HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

async function serve(t: Awaited<ReturnType<typeof makeAuthApp>>) {
  server = createHttpServer(t.app);
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const rpc = (token: string | undefined, method: string, params?: object) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...HEADERS, ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  return { rpc };
}

describe("token handling", () => {
  it("generates high-entropy prefixed tokens and stores only the hash", async () => {
    const t = await makeAuthApp();
    const u = await t.userWithToken("alice", [{ tool: TOOL, fields: ALL }]);
    expect(looksLikeToken(u.token)).toBe(true);
    expect(generateToken()).not.toBe(generateToken());
    const rows = await t.db.query("select * from tokens");
    expect(JSON.stringify(rows)).not.toContain(u.token);
    expect(rows[0]?.["token_hash"]).toBe(hashToken(u.token));
    const audit = await t.db.query("select detail, target from audit_log");
    expect(JSON.stringify(audit)).not.toContain(u.token);
  });

  it("caps the lifetime and requires an active user", async () => {
    const t = await makeAuthApp();
    const u = await t.userWithToken("alice", [{ tool: TOOL, fields: ALL }]);
    await expect(t.admin.createToken(u.userId, "x", 91, "test")).rejects.toBeInstanceOf(AdminError);
    await expect(t.admin.createToken(u.userId, "x", 0, "test")).rejects.toBeInstanceOf(AdminError);
    await t.admin.setUserStatus(u.userId, "disabled", "test");
    await expect(t.admin.createToken(u.userId, "x", 10, "test")).rejects.toBeInstanceOf(AdminError);
  });
});

describe("authentication on /mcp (security tests 4-6)", () => {
  it("returns 401 + WWW-Authenticate without a usable token", async () => {
    const t = await makeAuthApp();
    const { rpc } = await serve(t);
    for (const bad of [undefined, "", "abc", "mcp_short", `mcp_${"A".repeat(43)}`]) {
      const res = await rpc(bad, "tools/list");
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("Bearer");
    }
    expect(t.get).not.toHaveBeenCalled();
  });

  it("rejects non-Bearer schemes and the query string", async () => {
    const t = await makeAuthApp();
    const u = await t.userWithToken("alice", [{ tool: TOOL, fields: ALL }]);
    const { rpc } = await serve(t);
    const base = `http://127.0.0.1:${String(((server as Server).address() as AddressInfo).port)}`;
    const basic = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { ...HEADERS, authorization: `Basic ${u.token}` },
      body: "{}",
    });
    expect(basic.status).toBe(401);
    const qs = await fetch(`${base}/mcp?access_token=${u.token}`, {
      method: "POST",
      headers: HEADERS,
      body: "{}",
    });
    expect(qs.status).toBe(401);
    expect((await rpc(u.token, "tools/list")).status).toBe(200);
  });

  it("a revoked token stops working", async () => {
    const t = await makeAuthApp();
    const u = await t.userWithToken("alice", [{ tool: TOOL, fields: ALL }]);
    const { rpc } = await serve(t);
    expect((await rpc(u.token, "tools/list")).status).toBe(200);
    expect(await t.admin.revokeToken(u.id, "test")).toBe(true);
    expect((await rpc(u.token, "tools/list")).status).toBe(401);
  });

  it("an expired token stops working", async () => {
    const t = await makeAuthApp();
    const u = await t.userWithToken("alice", [{ tool: TOOL, fields: ALL }]);
    await t.db.query("update tokens set expires_at = now() - interval '1 second'");
    const { rpc } = await serve(t);
    expect((await rpc(u.token, "tools/list")).status).toBe(401);
  });

  it("a disabled Entra user loses access and revoke-all works", async () => {
    const t = await makeAuthApp();
    const u = await t.userWithToken("alice", [{ tool: TOOL, fields: ALL }]);
    const { rpc } = await serve(t);
    await t.admin.setUserStatus(u.userId, "disabled", "entra-sync");
    expect((await rpc(u.token, "tools/list")).status).toBe(401);
    await t.admin.setUserStatus(u.userId, "active", "entra-sync");
    expect((await rpc(u.token, "tools/list")).status).toBe(200);
    expect(await t.admin.revokeAllTokens(u.userId, "test")).toBe(1);
    expect((await rpc(u.token, "tools/list")).status).toBe(401);
  });

  it("a valid user without any profile gets 403, not an empty success", async () => {
    const t = await makeAuthApp();
    const u = await t.userWithToken("nobody", []);
    const { rpc } = await serve(t);
    expect((await rpc(u.token, "tools/list")).status).toBe(403);
    expect(t.get).not.toHaveBeenCalled();
  });
});

describe("kill switch (MCP_DISABLED_TOOLS)", () => {
  const PARTNER = "sankhya_partner_get";

  it("removes a tool for every profile, even a user who holds it, and keeps the others", async () => {
    const t = await makeAuthApp({ disabledTools: [TOOL] });
    const u = await t.userWithToken("alice", [
      { tool: TOOL, fields: ALL },
      { tool: PARTNER, fields: ["codParc"] },
    ]);
    const { rpc } = await serve(t);
    const list = (await (await rpc(u.token, "tools/list")).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((x) => x.name)).toEqual([PARTNER]);

    const call = await rpc(u.token, "tools/call", {
      name: TOOL,
      arguments: { codProd: 5 },
    });
    expect(JSON.stringify(await call.json())).toMatch(/not found|unknown|disabled|error/i);
    expect(t.get).not.toHaveBeenCalled();
  });

  it("a user whose only tool is switched off gets 403, like a user without a profile", async () => {
    const t = await makeAuthApp({ disabledTools: [TOOL] });
    const u = await t.userWithToken("bob", [{ tool: TOOL, fields: ALL }]);
    const { rpc } = await serve(t);
    expect((await rpc(u.token, "tools/list")).status).toBe(403);
  });
});

describe("profile enforcement (security test 7)", () => {
  it("tools/list and the output schema only expose granted fields", async () => {
    const t = await makeAuthApp();
    const u = await t.userWithToken("alice", [{ tool: TOOL, fields: ["codProd", "description"] }]);
    const { rpc } = await serve(t);
    const body = (await (await rpc(u.token, "tools/list")).json()) as {
      result: {
        tools: {
          name: string;
          outputSchema: { properties: { items: { items: { properties: object } } } };
        }[];
      };
    };
    const tool = body.result.tools[0];
    expect(tool?.name).toBe(TOOL);
    expect(Object.keys(tool?.outputSchema.properties.items.items.properties ?? {})).toEqual([
      "codProd",
      "description",
    ]);
  });

  it("calls return only granted fields, even though the ERP row has more", async () => {
    const t = await makeAuthApp();
    const u = await t.userWithToken("alice", [{ tool: TOOL, fields: ["codProd", "description"] }]);
    const { rpc } = await serve(t);
    const res = await rpc(u.token, "tools/call", { name: TOOL, arguments: { codProd: 5 } });
    const out = (await res.json()) as { result: { structuredContent: { items: object[] } } };
    expect(out.result.structuredContent.items).toEqual([{ codProd: 5, description: "Thing" }]);
    expect(JSON.stringify(out)).not.toContain("T-1");
  });

  it("an ungranted tool is not registered and cannot be called", async () => {
    const t = await makeAuthApp();
    await t.admin.saveProfile("empty-ish", "", [{ tool: TOOL, fields: ["codProd"] }], "test");
    const u = await t.userWithToken("alice", [{ tool: TOOL, fields: ["codProd"] }]);
    const { rpc } = await serve(t);
    const res = await rpc(u.token, "tools/call", {
      name: "sankhya_partner_get",
      arguments: { codParc: 1 },
    });
    const out = (await res.json()) as { result?: { isError?: boolean }; error?: unknown };
    expect(out.result?.isError === true || out.error !== undefined).toBe(true);
    expect(t.get).not.toHaveBeenCalled();
  });

  it("maxRecords and masks from the profile are applied", async () => {
    const rows = [1, 2, 3].map((n) => ({
      CODPROD: n,
      DESCRPROD: `Product ${String(n)}`,
      REFERENCIA: "ABCDEFG",
      ATIVO: "S",
    }));
    const t = await makeAuthApp({ rows });
    const u = await t.userWithToken("alice", [
      { tool: TOOL, fields: ALL, maxRecords: 2, masks: { reference: "last4" } },
    ]);
    const { rpc } = await serve(t);
    const res = await rpc(u.token, "tools/call", { name: TOOL, arguments: { codProd: 1 } });
    const out = (await res.json()) as {
      result: { structuredContent: { items: { reference: string }[]; truncated: boolean } };
    };
    expect(out.result.structuredContent.items).toHaveLength(2);
    expect(out.result.structuredContent.truncated).toBe(true);
    expect(out.result.structuredContent.items[0]?.reference).toBe("***DEFG");
  });

  it("users are isolated: each sees only their own profile", async () => {
    const t = await makeAuthApp();
    const a = await t.userWithToken("alice", [{ tool: TOOL, fields: ["codProd"] }]);
    const b = await t.userWithToken("bob", [{ tool: TOOL, fields: ALL }]);
    const { rpc } = await serve(t);
    const call = async (token: string) =>
      JSON.stringify(
        await (await rpc(token, "tools/call", { name: TOOL, arguments: { codProd: 5 } })).json(),
      );
    expect(await call(a.token)).not.toContain("Thing");
    expect(await call(b.token)).toContain("Thing");
  });

  it("a group assignment grants access and removing it revokes it", async () => {
    const t = await makeAuthApp();
    const u = await t.userWithToken("alice", []);
    await t.admin.saveProfile("viewers", "", [{ tool: TOOL, fields: ["codProd"] }], "test");
    await t.admin.setUserGroups(u.userId, ["aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"], "entra-sync");
    await t.admin.assign(
      { type: "group", id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" },
      "viewers",
      "test",
    );
    const { rpc } = await serve(t);
    expect((await rpc(u.token, "tools/list")).status).toBe(200);
    await t.admin.unassign(
      { type: "group", id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" },
      "viewers",
      "test",
    );
    expect((await rpc(u.token, "tools/list")).status).toBe(403);
  });
});

describe("admin boundaries (the UI can never widen the code)", () => {
  it("rejects unknown tools, unknown fields, blocked columns and masks on ungranted fields", async () => {
    const t = await makeAuthApp();
    const save = (tools: Parameters<typeof t.admin.saveProfile>[2]) =>
      t.admin.saveProfile("p1", "", tools, "test");
    await expect(save([{ tool: "sankhya_nope", fields: ["x"] }])).rejects.toBeInstanceOf(
      AdminError,
    );
    await expect(save([{ tool: TOOL, fields: ["senha"] }])).rejects.toBeInstanceOf(AdminError);
    await expect(save([{ tool: TOOL, fields: [] }])).rejects.toBeInstanceOf(AdminError);
    await expect(
      save([{ tool: TOOL, fields: ["codProd"], masks: { reference: "redact" } }]),
    ).rejects.toBeInstanceOf(AdminError);
    await expect(
      save([{ tool: TOOL, fields: ["codProd"], maxRecords: 1000 }]),
    ).rejects.toBeInstanceOf(AdminError);
    await expect(t.admin.saveProfile("Bad Name!", "", [], "test")).rejects.toBeInstanceOf(
      AdminError,
    );
  });

  it("records every change in the audit log with the actor", async () => {
    const t = await makeAuthApp();
    await t.userWithToken("alice", [{ tool: TOOL, fields: ALL }]);
    const actions = (await t.db.query<{ action: string }>("select action from audit_log")).map(
      (r) => r.action,
    );
    expect(actions).toEqual(
      expect.arrayContaining(["user.upsert", "profile.save", "assignment.add", "token.create"]),
    );
  });
});

describe("cache and failure behaviour", () => {
  it("keeps the last good policy if the policy read fails, and never fails open", async () => {
    const t = await makeAuthApp();
    const u = await t.userWithToken("alice", [{ tool: TOOL, fields: ["codProd"] }]);
    let fail = false;
    const flaky: Db = {
      ...t.db,
      query: <T>(sql: string, params?: readonly unknown[]) =>
        fail && sql.includes("profile_tools")
          ? Promise.reject(new Error("db down"))
          : t.db.query<T>(sql, params),
    };
    const auth = new AuthService(flaky, toolCatalog(), { tokenCacheMs: 60_000, policyCacheMs: 0 });
    expect((await auth.authenticate(u.token))?.grants.has(TOOL)).toBe(true);
    fail = true;
    expect((await auth.authenticate(u.token))?.grants.has(TOOL)).toBe(true); // last good

    const fresh = new AuthService(flaky, toolCatalog(), { tokenCacheMs: 60_000, policyCacheMs: 0 });
    expect((await fresh.authenticate(u.token))?.grants.size).toBe(0); // no history -> deny
  });

  it("fails closed (throws, never authenticates) when the token lookup fails", async () => {
    const t = await makeAuthApp();
    const u = await t.userWithToken("alice", [{ tool: TOOL, fields: ["codProd"] }]);
    const broken: Db = { ...t.db, query: () => Promise.reject(new Error("db down")) };
    const auth = new AuthService(broken, toolCatalog(), { tokenCacheMs: 0 });
    await expect(auth.authenticate(u.token)).rejects.toThrow();
  });

  it("the token cache bounds revocation latency", async () => {
    const t = await makeAuthApp();
    const u = await t.userWithToken("alice", [{ tool: TOOL, fields: ["codProd"] }]);
    let now = 1_000;
    const auth = new AuthService(t.db, toolCatalog(), {
      tokenCacheMs: 15_000,
      policyCacheMs: 30_000,
      now: () => now,
    });
    expect(await auth.authenticate(u.token)).not.toBeNull();
    await t.db.query("update tokens set revoked_at = now()");
    expect(await auth.authenticate(u.token)).not.toBeNull(); // still cached
    now += 15_001;
    expect(await auth.authenticate(u.token)).toBeNull(); // cache expired -> revoked
  });
});
