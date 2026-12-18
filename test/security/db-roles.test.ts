import { beforeAll, describe, expect, it } from "vitest";
import { AdminService } from "../../src/admin/service.js";
import { AdminSessions } from "../../src/admin/ui/sessions.js";
import {
  ACCESS,
  ROLES,
  applyGrants,
  grantStatements,
  provisionRoles,
  unmanagedTables,
} from "../../src/db/access.js";
import { type Db, openEmbedded } from "../../src/db/db.js";
import { MIGRATIONS, migrate, pendingMigrations } from "../../src/db/migrate.js";
import { AuthService } from "../../src/auth/auth-service.js";
import { StaticDirectory } from "../../src/entra/directory.js";
import { EntraSync } from "../../src/entra/sync.js";
import { adminCatalogOptions, toolCatalog } from "../../src/tools/catalog.js";

// Passwords of the throwaway roles of this test; they only exist inside the embedded database.
const PW = { mcp: "m".repeat(24), admin: "a".repeat(24), migrator: "g".repeat(24) };
const TOOL = "sankhya_product_get";

/**
 * A view of one database through one role. PGlite has one session, so every call is serialised and
 * wrapped in SET ROLE / RESET ROLE: whatever the code under test does, it does it with exactly the
 * privileges of that role.
 */
function makeRoleViews(base: Db) {
  const lock = { tail: Promise.resolve() as Promise<unknown> };
  return (role: string): Db => {
    const run = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = lock.tail.then(async () => {
        await base.exec(`set role "${role}"`);
        try {
          return await fn();
        } finally {
          await base.exec("rollback; reset role").catch(() => base.exec("reset role"));
        }
      });
      lock.tail = next.catch(() => undefined);
      return next;
    };
    return {
      query: (sql, params) => run(() => base.query(sql, params)),
      exec: (sql) => run(() => base.exec(sql)),
      close: () => Promise.resolve(),
    };
  };
}

async function denied(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected a permission error, but the statement went through");
}

let base: Db;
let as: (role: string) => Db;
let owner: Db; // mcp_migrator: the schema owner
let mcp: Db; // what the data plane's login user can do
let adminDb: Db; // what the management UI's login user can do
let provisioned: string[] = [];

beforeAll(async () => {
  base = await openEmbedded();
  as = makeRoleViews(base);
  provisioned = await provisionRoles(base, PW);
  owner = as(ROLES.migrator);
  await migrate(owner);
  await applyGrants(owner);
  mcp = as(ROLES.mcpLogin);
  adminDb = as(ROLES.adminLogin);
}, 60_000);

describe("database roles: the access matrix is complete", () => {
  it("has a decision for every table the migrations create, and no stale entry", async () => {
    expect(await unmanagedTables(owner)).toEqual([]);
    const tables = (
      await owner.query<{ t: string }>(
        "select tablename as t from pg_tables where schemaname = 'public'",
      )
    ).map((r) => r.t);
    for (const t of Object.keys(ACCESS)) expect(tables, `stale entry: ${t}`).toContain(t);
  });

  it("refuses to grant anything while a table has no decision, and changes nothing", async () => {
    await owner.exec("create table rogue (x int)");
    try {
      await expect(applyGrants(owner)).rejects.toThrow(/no access decision.*rogue/);
      await denied(mcp.query("select 1 from rogue")); // still closed
    } finally {
      await owner.exec("drop table rogue");
    }
  });

  it("refuses to run before the roles exist", async () => {
    const fresh = await openEmbedded();
    await migrate(fresh);
    await expect(applyGrants(fresh)).rejects.toThrow(/db-provision/);
    await fresh.close();
  });

  it("is idempotent: applying twice leaves the same privileges", async () => {
    const snapshot = async () =>
      (
        await owner.query<{ g: string }>(
          `select grantee || ':' || table_name || ':' || privilege_type as g
             from information_schema.role_table_grants
            where table_schema = 'public' and grantee in ('mcp_runtime','admin_runtime','PUBLIC') order by 1`,
        )
      ).map((r) => r.g);
    const before = await snapshot();
    await applyGrants(owner);
    expect(await snapshot()).toEqual(before);
    expect(before.length).toBeGreaterThan(20);
    expect(before.filter((g) => g.startsWith("PUBLIC:"))).toEqual([]);
  });

  it("only ever grants named privileges: no ALL, no GRANT OPTION, nothing to PUBLIC", () => {
    const sql = grantStatements().join("\n");
    expect(sql).not.toMatch(/grant all/i);
    expect(sql).not.toMatch(/with grant option/i);
    expect(sql).not.toMatch(/grant [^\n]* to public/i);
  });
});

describe("data plane (mcp_app): reads policy and tokens, nothing else", () => {
  it("runs the real authentication path: token lookup, policy load and last_used_at", async () => {
    // Seeded through the management role: the two processes meet only in the database.
    const catalog = toolCatalog();
    const seed = new AdminService(adminDb, catalog, undefined, adminCatalogOptions());
    const userId = await seed.upsertUser(
      { tenantId: "t", oid: "alice", upn: "alice@x.test" },
      "test",
    );
    await seed.saveProfile(
      "p-alice",
      "",
      [{ tool: TOOL, fields: ["codProd", "description"] }],
      "test",
    );
    await seed.assign({ type: "user", id: userId }, "p-alice", "test");
    const { token } = await seed.createToken(userId, "test", 30, "test");

    const auth = new AuthService(mcp, catalog, { tokenCacheMs: 0, policyCacheMs: 0 });
    const principal = await auth.authenticate(token);
    expect(principal?.userId).toBe(userId);
    expect([...(principal?.grants.get(TOOL)?.fields ?? [])]).toEqual(["codProd", "description"]);
    expect(await auth.authenticate(`mcp_${"A".repeat(43)}`)).toBeNull();

    // recordUse is fire-and-forget: give it a turn, then read the stamp as the owner.
    await new Promise((r) => setTimeout(r, 50));
    const used = await owner.query<{ last_used_at: string | null }>(
      "select last_used_at from tokens where user_id = $1",
      [userId],
    );
    expect(used[0]?.last_used_at).not.toBeNull();
    expect(await pendingMigrations(mcp)).toEqual([]);
  });

  it("cannot read what only the management plane needs", async () => {
    for (const t of [
      "audit_log",
      "admin_sessions",
      "admin_login_states",
      "profile_change_requests",
      "sync_leases",
    ]) {
      expect(await denied(mcp.query(`select count(*) from ${t}`))).toMatch(/permission denied/);
    }
  });

  it("cannot write policy, users or tokens, except the last_used_at stamp", async () => {
    const stmts = [
      "insert into users (tenant_id, entra_oid, upn) values ('t','x','x@x.test')",
      "update users set status = 'disabled'",
      "delete from users",
      "insert into profiles (name, description, updated_by) values ('p','','x')",
      "update profiles set description = 'x'",
      "delete from profile_tools",
      "insert into assignments (subject_type, subject_id, profile_id) select 'user', 'x', id from profiles limit 1",
      "delete from assignments",
      "update tokens set revoked_at = now()",
      "update tokens set expires_at = now() + interval '1000 years'",
      "insert into tokens (user_id, label, prefix, token_hash, expires_at, created_by) select id, 'l', 'p', 'h', now(), 'x' from users limit 1",
      "delete from tokens",
    ];
    for (const s of stmts) expect(await denied(mcp.query(s)), s).toMatch(/permission denied/);
    // The one column it may write.
    await mcp.query("update tokens set last_used_at = now()");
  });

  it("cannot change the schema or the migration history", async () => {
    for (const s of [
      "create table t_evil (x int)",
      "drop table tokens",
      "alter table tokens add column x int",
      "insert into schema_migrations (id) values ('999_x')",
      "truncate tokens",
      "create role r_evil",
    ]) {
      expect(await denied(mcp.exec(s)), s).toMatch(/permission denied|must have|must be owner/);
    }
  });
});

describe("management plane (admin_app): writes policy and sessions, only appends to the audit", () => {
  it("runs the real session store (login state and sessions)", async () => {
    const sessions = new AdminSessions(adminDb, { idleMs: 60_000, maxMs: 600_000 });
    const begin = await sessions.beginLogin();
    expect(await sessions.consumeLogin(begin.state)).toBeDefined();
    const created = await sessions.create({
      subject: "s",
      oid: undefined,
      tenantId: undefined,
      upn: "u@x.test",
      name: "U",
      groups: [],
    });
    expect((await sessions.lookup(created.cookie))?.csrf).toBe(created.csrf);
    await sessions.destroy(created.cookie);
    expect(await sessions.lookup(created.cookie)).toBeUndefined();
  });

  it("runs the real directory sync, lease included", async () => {
    const admin = new AdminService(adminDb, toolCatalog(), undefined, adminCatalogOptions());
    const sync = new EntraSync(
      adminDb,
      admin,
      new StaticDirectory([
        {
          oid: "00000000-0000-0000-0000-000000000009",
          upn: "carol@x.test",
          displayName: "Carol",
          enabled: true,
          groups: ["aaaaaaaa-0000-0000-0000-000000000001"],
        },
      ]),
      {
        tenantId: "11111111-1111-1111-1111-111111111111",
        groupIds: ["aaaaaaaa-0000-0000-0000-000000000001"],
        maxDisablePercent: 100,
      },
    );
    const result = await sync.run();
    expect(result.created).toBe(1);
    const lease = await owner.query<{ expires_at: string }>("select expires_at from sync_leases");
    expect(lease).toHaveLength(1); // released: expires_at is now, and the next run can take it
  });

  it("runs the real policy administration, token lifecycle and audit trail", async () => {
    const catalog = toolCatalog();
    const admin = new AdminService(adminDb, catalog, undefined, adminCatalogOptions());
    const userId = await admin.upsertUser({ tenantId: "t", oid: "bob", upn: "bob@x.test" }, "test");
    await admin.saveProfile("p-bob", "", [{ tool: TOOL, fields: ["codProd"] }], "test");
    await admin.assign({ type: "user", id: userId }, "p-bob", "test");
    const { id } = await admin.createToken(userId, "test", 30, "test");
    expect(await admin.revokeToken(id, "test")).toBe(true);
    await admin.unassign({ type: "user", id: userId }, "p-bob", "test");
    await admin.setUserStatus(userId, "disabled", "test");
    const actions = await owner.query<{ action: string }>("select distinct action from audit_log");
    expect(actions.map((a) => a.action)).toEqual(
      expect.arrayContaining(["token.create", "token.revoke", "user.status"]),
    );
  });

  it("can append to the audit log but never rewrite or erase it", async () => {
    await adminDb.query("insert into audit_log (actor, action, target) values ('t','x','y')");
    for (const s of [
      "update audit_log set actor = 'someone else'",
      "delete from audit_log",
      "truncate audit_log",
    ]) {
      expect(await denied(adminDb.exec(s)), s).toMatch(/permission denied|must be owner/);
    }
  });

  it("cannot change the schema, the history or delete users and tokens", async () => {
    for (const s of [
      "create table t_evil (x int)",
      "drop table users",
      "alter table users add column x int",
      "insert into schema_migrations (id) values ('999_x')",
      "delete from users",
      "delete from tokens",
      "create role r_evil",
    ]) {
      expect(await denied(adminDb.exec(s)), s).toMatch(/permission denied|must have|must be owner/);
    }
  });

  it("is not a member of the data plane's role, and the other way round", async () => {
    const m = await owner.query<{ member: string; role: string }>(
      `select m.rolname as member, r.rolname as role
         from pg_auth_members a join pg_roles m on m.oid = a.member join pg_roles r on r.oid = a.roleid
        where m.rolname in ('mcp_app','admin_app','mcp_migrator')`,
    );
    expect(m.map((x) => `${x.member}>${x.role}`).sort()).toEqual([
      "admin_app>admin_runtime",
      "mcp_app>mcp_runtime",
    ]);
  });
});

describe("database roles: provisioning", () => {
  it("creates login users that cannot escalate, with no password in any result", async () => {
    const roles = await owner.query(
      `select rolname, rolsuper, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication
         from pg_roles where rolname in ('mcp_app','admin_app','mcp_migrator','mcp_runtime','admin_runtime') order by 1`,
    );
    expect(roles).toHaveLength(5);
    for (const r of roles) {
      expect(r["rolsuper"], String(r["rolname"])).toBe(false);
      expect(r["rolcreaterole"]).toBe(false);
      expect(r["rolcreatedb"]).toBe(false);
      expect(r["rolreplication"]).toBe(false);
      expect(r["rolcanlogin"]).toBe(
        ["mcp_app", "admin_app", "mcp_migrator"].includes(String(r["rolname"])),
      );
    }
    const text = JSON.stringify(roles);
    for (const pw of Object.values(PW)) expect(text).not.toContain(pw);
  });

  it("returns role names and nothing else: no password ever leaves the function", () => {
    expect([...provisioned].sort()).toEqual(
      ["admin_app", "admin_runtime", "mcp_app", "mcp_migrator", "mcp_runtime"].sort(),
    );
    for (const pw of Object.values(PW)) expect(JSON.stringify(provisioned)).not.toContain(pw);
  });

  it("rejects short or repeated passwords, and says nothing about their value", async () => {
    const fresh = await openEmbedded();
    const secret = "short-secret-value";
    const err = await provisionRoles(fresh, {
      mcp: secret,
      admin: PW.admin,
      migrator: PW.migrator,
    }).catch((e: unknown) => (e as Error).message);
    expect(err).toMatch(/at least 24/);
    expect(String(err)).not.toContain(secret);
    await expect(
      provisionRoles(fresh, { mcp: PW.mcp, admin: PW.mcp, migrator: PW.migrator }),
    ).rejects.toThrow(/must differ/);
    expect((await fresh.query("select 1 from pg_roles where rolname = 'mcp_app'")).length).toBe(0);
    await fresh.close();
  });

  it("can be run again to rotate a password without recreating the roles", async () => {
    const before = await owner.query<{ oid: number }>(
      "select oid from pg_roles where rolname = 'mcp_app'",
    );
    await provisionRoles(base, { mcp: "n".repeat(24), admin: PW.admin, migrator: PW.migrator });
    const after = await owner.query<{ oid: number }>(
      "select oid from pg_roles where rolname = 'mcp_app'",
    );
    expect(after[0]?.oid).toBe(before[0]?.oid);
  });

  it("keeps a stranger out: a role outside the three has no table privileges", async () => {
    await base.exec("create role stranger nologin");
    const stranger = as("stranger");
    for (const t of ["users", "tokens", "profiles", "audit_log"]) {
      expect(await denied(stranger.query(`select count(*) from ${t}`)), t).toMatch(
        /permission denied/,
      );
    }
  });

  it("covers every migration: the matrix test breaks when one adds a table", () => {
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(6);
  });
});
