import { MockAgent } from "undici";
import { describe, expect, it } from "vitest";
import { loadEntraConfig } from "../../src/entra/config.js";
import {
  DirectoryError,
  GraphDirectory,
  StaticDirectory,
  type DirectoryUser,
} from "../../src/entra/directory.js";
import { EntraSync, LeaseHeldError, SyncGuardError } from "../../src/entra/sync.js";
import { makeAuthApp } from "../helpers.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const G_USERS = "aaaaaaaa-0000-0000-0000-000000000001";
const G_ADMINS = "aaaaaaaa-0000-0000-0000-000000000002";
const oid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

const person = (n: number, over: Partial<DirectoryUser> = {}): DirectoryUser => ({
  oid: oid(n),
  upn: `user${String(n)}@ayko.test`,
  displayName: `User ${String(n)}`,
  enabled: true,
  groups: [G_USERS],
  ...over,
});

async function setup(initial: DirectoryUser[], maxDisablePercent = 50) {
  const t = await makeAuthApp();
  let users = initial;
  const directory = {
    fetchMembers: (g: readonly string[]) => new StaticDirectory(users).fetchMembers(g),
  };
  const sync = new EntraSync(t.db, t.admin, directory, {
    tenantId: TENANT,
    groupIds: [G_USERS, G_ADMINS],
    maxDisablePercent,
  });
  return {
    ...t,
    sync,
    set: (next: DirectoryUser[]) => {
      users = next;
    },
    failWith: (error: Error) => {
      Object.assign(directory, { fetchMembers: () => Promise.reject(error) });
    },
    row: async (n: number) =>
      (
        await t.db.query<{
          status: string;
          disabled_reason: string | null;
          upn: string;
          id: string;
        }>("select id, status, disabled_reason, upn from users where entra_oid = $1", [oid(n)])
      )[0],
    groups: async (n: number) =>
      (
        await t.db.query<{ group_id: string }>(
          "select group_id from user_groups where user_id = (select id from users where entra_oid = $1) order by 1",
          [oid(n)],
        )
      ).map((r) => r.group_id),
  };
}

describe("EntraSync", () => {
  it("creates users and mirrors their group membership", async () => {
    const s = await setup([person(1), person(2, { groups: [G_USERS, G_ADMINS] })]);
    const report = await s.sync.run();
    expect(report).toMatchObject({ membersSeen: 2, created: 2, disabled: 0 });
    expect((await s.row(1))?.status).toBe("active");
    expect(await s.groups(2)).toEqual([G_USERS, G_ADMINS]);
  });

  it("is idempotent: a second run changes nothing", async () => {
    const s = await setup([person(1), person(2)]);
    await s.sync.run();
    const again = await s.sync.run();
    expect(again).toMatchObject({
      created: 0,
      updated: 0,
      disabled: 0,
      reactivated: 0,
      groupChanges: 0,
    });
  });

  it("dry run reports but writes nothing", async () => {
    const s = await setup([person(1)]);
    const report = await s.sync.run({ dryRun: true });
    expect(report).toMatchObject({ dryRun: true, created: 1 });
    expect(await s.row(1)).toBeUndefined();
  });

  it("disables users removed from the groups and revokes their tokens", async () => {
    const s = await setup([person(1), person(2), person(3), person(4)]);
    await s.sync.run();
    const user = await s.row(4);
    const token = await s.admin.createToken(user?.id as string, "x", 30, "test");
    expect(await s.auth.authenticate(token.token)).not.toBeNull(); // valid token, no profile yet
    s.set([person(1), person(2), person(3)]);
    const report = await s.sync.run();
    expect(report).toMatchObject({ disabled: 1, tokensRevoked: 1 });
    expect(await s.row(4)).toMatchObject({ status: "disabled", disabled_reason: "entra" });
    const rows = await s.db.query<{ revoked_at: unknown }>("select revoked_at from tokens");
    expect(rows[0]?.revoked_at).not.toBeNull();
  });

  it("disables a user whose Entra account is disabled", async () => {
    const s = await setup([person(1), person(2)]);
    await s.sync.run();
    s.set([person(1), person(2, { enabled: false })]);
    const report = await s.sync.run();
    expect(report.disabled).toBe(1);
    expect((await s.row(2))?.status).toBe("disabled");
  });

  it("re-enables only users the sync itself disabled", async () => {
    const s = await setup([person(1), person(2), person(3)]);
    await s.sync.run();
    const two = await s.row(2);
    const three = await s.row(3);
    await s.admin.setUserStatus(three?.id as string, "disabled", "admin-cli", "admin");
    s.set([person(1), person(3)]);
    await s.sync.run(); // user 2 leaves the groups
    expect((await s.row(2))?.disabled_reason).toBe("entra");
    s.set([person(1), person(2), person(3)]);
    const report = await s.sync.run();
    expect(report.reactivated).toBe(1);
    expect((await s.row(2))?.status).toBe("active");
    expect((await s.row(3))?.status).toBe("disabled"); // admin decision survives
    expect(two?.id).toBeDefined();
  });

  it("updates UPN/display name changes (the oid is the identity)", async () => {
    const s = await setup([person(1)]);
    await s.sync.run();
    s.set([person(1, { upn: "renamed@ayko.test" })]);
    expect((await s.sync.run()).updated).toBe(1);
    expect((await s.row(1))?.upn).toBe("renamed@ayko.test");
  });

  it("does not create accounts for users that are already disabled in Entra", async () => {
    const s = await setup([person(1), person(2, { enabled: false })]);
    expect((await s.sync.run()).created).toBe(1);
    expect(await s.row(2)).toBeUndefined();
  });

  it("never touches users of another tenant", async () => {
    const s = await setup([person(1)]);
    await s.sync.run();
    await s.admin.upsertUser({ tenantId: "other-tenant", oid: "x", upn: "x@other.test" }, "test");
    s.set([person(1)]);
    await s.sync.run();
    const other = await s.db.query<{ status: string }>(
      "select status from users where tenant_id = 'other-tenant'",
    );
    expect(other[0]?.status).toBe("active");
  });

  it("aborts without changes when the directory fails (a Graph outage locks nobody out)", async () => {
    const s = await setup([person(1), person(2)]);
    await s.sync.run();
    s.failWith(new DirectoryError("graph down"));
    await expect(s.sync.run()).rejects.toThrow("graph down");
    expect((await s.row(1))?.status).toBe("active");
    expect(s.sync.lastRun?.ok).toBe(false);
  });

  it("refuses to disable everyone when the directory comes back empty", async () => {
    const s = await setup([person(1), person(2)]);
    await s.sync.run();
    s.set([]);
    await expect(s.sync.run()).rejects.toBeInstanceOf(SyncGuardError);
    expect((await s.row(1))?.status).toBe("active");
  });

  it("mass-disable guard: aborts when too many users would be disabled at once", async () => {
    const s = await setup(
      [1, 2, 3, 4, 5, 6].map((n) => person(n)),
      50,
    );
    await s.sync.run();
    s.set([person(1), person(2)]); // 4 of 6 = 66% > 50%
    await expect(s.sync.run()).rejects.toBeInstanceOf(SyncGuardError);
    expect((await s.row(6))?.status).toBe("active");
    s.set([1, 2, 3, 4].map((n) => person(n))); // 2 of 6 = 33%
    expect((await s.sync.run()).disabled).toBe(2);
  });

  it("refuses overlapping runs", async () => {
    const s = await setup([person(1)]);
    const first = s.sync.run();
    await expect(s.sync.run()).rejects.toBeInstanceOf(SyncGuardError);
    await first;
  });

  it("group membership drives access end to end (group profile + sync)", async () => {
    const s = await setup([person(1)]);
    await s.admin.saveProfile(
      "viewers",
      "",
      [{ tool: "sankhya_product_get", fields: ["codProd"] }],
      "test",
    );
    await s.admin.assign({ type: "group", id: G_USERS }, "viewers", "test");
    await s.sync.run();
    const user = await s.row(1);
    const token = await s.admin.createToken(user?.id as string, "x", 30, "test");
    expect((await s.auth.authenticate(token.token))?.grants.has("sankhya_product_get")).toBe(true);
    s.set([person(1, { groups: [G_ADMINS] })]);
    await s.sync.run();
    expect((await s.auth.authenticate(token.token))?.grants.size).toBe(0);
  });
});

describe("EntraSync lease (several replicas)", () => {
  const options = { tenantId: TENANT, groupIds: [G_USERS], maxDisablePercent: 50 };
  const gated = () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let entered!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    const directory = {
      fetchMembers: async (g: readonly string[]) => {
        entered();
        await gate;
        return new StaticDirectory([person(1)]).fetchMembers(g);
      },
    };
    return { directory, open, started };
  };
  const plain = new StaticDirectory([person(1)]);

  it("lets one replica sync at a time and the other one in as soon as it is done", async () => {
    const t = await makeAuthApp();
    const a = gated();
    const first = new EntraSync(t.db, t.admin, a.directory, options);
    const second = new EntraSync(t.db, t.admin, plain, options);
    const running = first.run();
    await a.started;
    await expect(second.run()).rejects.toBeInstanceOf(LeaseHeldError);
    expect(await t.db.query("select 1 from users")).toHaveLength(0);
    a.open();
    await running;
    expect((await second.run()).membersSeen).toBe(1);
  });

  it("is not a failure for the loop: a replica that loses the lease logs nothing as an error", async () => {
    const t = await makeAuthApp();
    const a = gated();
    const lines: string[] = [];
    const logger = {
      info: () => undefined,
      error: (_o: unknown, m: string) => void lines.push(m),
      debug: (m: string) => void lines.push(`debug:${m}`),
    };
    const first = new EntraSync(t.db, t.admin, a.directory, options);
    const second = new EntraSync(t.db, t.admin, plain, options, logger as never);
    const running = first.run();
    await a.started;
    await second.run().catch(() => undefined);
    expect(lines.some((l) => l.includes("failed"))).toBe(false);
    a.open();
    await running;
  });

  it("does not need the lease for a dry run", async () => {
    const t = await makeAuthApp();
    const a = gated();
    const first = new EntraSync(t.db, t.admin, a.directory, options);
    const second = new EntraSync(t.db, t.admin, plain, options);
    const running = first.run();
    await a.started;
    expect((await second.run({ dryRun: true })).dryRun).toBe(true);
    a.open();
    await running;
  });

  it("takes over a lease that has expired (a crashed replica does not block the others)", async () => {
    const t = await makeAuthApp();
    await t.db.query(
      "insert into sync_leases (name, holder, expires_at) values ('entra-sync', 'dead-replica', now() - interval '1 minute')",
    );
    const sync = new EntraSync(t.db, t.admin, plain, options);
    expect((await sync.run()).created).toBe(1);
    const [row] = await t.db.query<{ holder: string }>(
      "select holder from sync_leases where name = 'entra-sync'",
    );
    expect(row?.holder).not.toBe("dead-replica");
  });

  it("never takes a lease that is still valid", async () => {
    const t = await makeAuthApp();
    await t.db.query(
      "insert into sync_leases (name, holder, expires_at) values ('entra-sync', 'other', now() + interval '5 minutes')",
    );
    const sync = new EntraSync(t.db, t.admin, plain, options);
    await expect(sync.run()).rejects.toBeInstanceOf(LeaseHeldError);
    expect(await t.db.query("select 1 from users")).toHaveLength(0);
  });

  it("releases the lease when the run fails, so the next attempt is not locked out", async () => {
    const t = await makeAuthApp();
    const broken = new EntraSync(
      t.db,
      t.admin,
      { fetchMembers: () => Promise.reject(new DirectoryError("graph down")) },
      options,
    );
    await expect(broken.run()).rejects.toThrow(/graph down/);
    const next = new EntraSync(t.db, t.admin, plain, options);
    expect((await next.run()).created).toBe(1);
  });
});

describe("GraphDirectory", () => {
  function build() {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const dir = new GraphDirectory({
      tenantId: TENANT,
      clientId: "22222222-2222-2222-2222-222222222222",
      clientSecret: "super-secret-client-value",
      dispatcher: agent,
    });
    return {
      dir,
      login: agent.get("https://login.microsoftonline.com"),
      graph: agent.get("https://graph.microsoft.com"),
    };
  }
  const token = { access_token: "tok-123", expires_in: 3600 };

  it("authenticates with client credentials and follows pages, merging groups per user", async () => {
    const { dir, login, graph } = build();
    login
      .intercept({ path: `/${TENANT}/oauth2/v2.0/token`, method: "POST" })
      .reply(200, JSON.stringify(token));
    graph
      .intercept({ path: new RegExp(`/v1.0/groups/${G_USERS}/transitiveMembers`), method: "GET" })
      .reply(
        200,
        JSON.stringify({
          value: [
            {
              id: oid(1),
              userPrincipalName: "A@Ayko.test",
              displayName: "A",
              accountEnabled: true,
            },
          ],
          "@odata.nextLink": `https://graph.microsoft.com/v1.0/next-page?x=1`,
        }),
      );
    graph.intercept({ path: "/v1.0/next-page?x=1", method: "GET" }).reply(
      200,
      JSON.stringify({
        value: [{ id: oid(2), userPrincipalName: "b@ayko.test", accountEnabled: false }],
      }),
    );
    graph
      .intercept({ path: new RegExp(`/v1.0/groups/${G_ADMINS}/transitiveMembers`), method: "GET" })
      .reply(
        200,
        JSON.stringify({
          value: [{ id: oid(1), userPrincipalName: "a@ayko.test", accountEnabled: true }],
        }),
      );

    const users = await dir.fetchMembers([G_USERS, G_ADMINS]);
    expect(users).toHaveLength(2);
    const a = users.find((u) => u.oid === oid(1));
    expect(a).toMatchObject({ upn: "a@ayko.test", enabled: true });
    expect(a?.groups.sort()).toEqual([G_USERS, G_ADMINS]);
    expect(users.find((u) => u.oid === oid(2))?.enabled).toBe(false);
  });

  it("refuses a next link that points to another host (the token must not leave Graph)", async () => {
    const { dir, login, graph } = build();
    login.intercept({ path: /token/, method: "POST" }).reply(200, JSON.stringify(token));
    graph
      .intercept({ path: /transitiveMembers/, method: "GET" })
      .reply(200, JSON.stringify({ value: [], "@odata.nextLink": "https://evil.example/steal" }));
    await expect(dir.fetchMembers([G_USERS])).rejects.toThrow(/unexpected host/);
  });

  it("rejects non-GUID group ids and fails with a sanitized message on HTTP errors", async () => {
    const { dir, login, graph } = build();
    await expect(dir.fetchMembers(["../../users"])).rejects.toBeInstanceOf(DirectoryError);
    login.intercept({ path: /token/, method: "POST" }).reply(200, JSON.stringify(token));
    graph
      .intercept({ path: /transitiveMembers/, method: "GET" })
      .reply(403, "Insufficient privileges tok-123");
    const error = (await dir.fetchMembers([G_USERS]).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("Microsoft Graph request failed (HTTP 403).");
    expect(error.message).not.toContain("tok-123");
  });

  it("does not leak the client secret when the token request fails", async () => {
    const { dir, login } = build();
    login
      .intercept({ path: /token/, method: "POST" })
      .reply(401, "bad secret super-secret-client-value");
    const error = (await dir.fetchMembers([G_USERS]).catch((e: unknown) => e)) as Error;
    expect(error.message).toBe("Entra token request failed (HTTP 401).");
  });
});

describe("Entra configuration", () => {
  const base = {
    ENTRA_TENANT_ID: TENANT,
    ENTRA_CLIENT_ID: "22222222-2222-2222-2222-222222222222",
    ENTRA_CLIENT_SECRET: "super-secret-client-value",
    ENTRA_GROUP_IDS: `${G_USERS}, ${G_ADMINS.toUpperCase()}`,
  };

  it("is off when nothing is set and on when all four are", () => {
    expect(loadEntraConfig({})).toBeUndefined();
    const cfg = loadEntraConfig(base);
    expect(cfg?.groupIds).toEqual([G_USERS, G_ADMINS]);
    expect(cfg?.intervalMs).toBe(300_000);
  });

  it("rejects partial or malformed settings", () => {
    expect(() => loadEntraConfig({ ENTRA_TENANT_ID: TENANT })).toThrow(/together/);
    expect(() => loadEntraConfig({ ...base, ENTRA_GROUP_IDS: "not-a-guid" })).toThrow(/GUID/);
    expect(() => loadEntraConfig({ ...base, ENTRA_TENANT_ID: "contoso.onmicrosoft.com" })).toThrow(
      /GUID/,
    );
  });
});
