import type { Db } from "./db.js";

/**
 * Database privileges per process (ADR-0009: one database role per process).
 *
 *  - `mcp_migrator`  (login) owns the schema objects and runs migrations; nothing else has DDL.
 *  - `mcp_runtime`   (group) is what the data plane's login user, `mcp_app`, is a member of: it can
 *                    read policy and tokens and stamp `tokens.last_used_at`, and nothing more.
 *  - `admin_runtime` (group) is what the management UI's login user, `admin_app`, is a member of:
 *                    it writes policy, tokens and sessions, and may only APPEND to `audit_log`.
 *
 * Every table has an explicit decision here. A migration that adds a table without one makes
 * `applyGrants` refuse to run, so a new table can never be silently open or silently unreachable.
 */
export const ROLES = {
  migrator: "mcp_migrator",
  mcp: "mcp_runtime",
  admin: "admin_runtime",
  mcpLogin: "mcp_app",
  adminLogin: "admin_app",
} as const;

type Privilege = "select" | "insert" | "update" | "delete" | `update(${string})`;
type Group = "mcp" | "admin";

export const ACCESS: Readonly<Record<string, Partial<Record<Group, readonly Privilege[]>>>> = {
  schema_migrations: { mcp: ["select"], admin: ["select"] },
  users: { mcp: ["select"], admin: ["select", "insert", "update"] },
  user_groups: { mcp: ["select"], admin: ["select", "insert", "delete"] },
  profiles: { mcp: ["select"], admin: ["select", "insert", "update", "delete"] },
  profile_tools: { mcp: ["select"], admin: ["select", "insert", "delete"] },
  assignments: { mcp: ["select"], admin: ["select", "insert", "delete"] },
  tokens: { mcp: ["select", "update(last_used_at)"], admin: ["select", "insert", "update"] },
  // Append-only: no update, no delete, for anybody but the owner.
  audit_log: { admin: ["select", "insert"] },
  admin_login_states: { admin: ["select", "insert", "delete"] },
  admin_sessions: { admin: ["select", "insert", "update", "delete"] },
  profile_change_requests: { admin: ["select", "insert", "update"] },
  sync_leases: { admin: ["select", "insert", "update"] },
};

/** Sequences the UI needs to insert (bigserial). */
const SEQUENCES: Readonly<Record<string, readonly Group[]>> = { audit_log_id_seq: ["admin"] };

const IDENT = /^[a-z][a-z0-9_]*$/;
const COLUMN_PRIV = /^update\(([a-z][a-z0-9_]*)\)$/;

function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`unsafe identifier: ${name}`);
  return `"${name}"`;
}

/** The statements that make the database match ACCESS. Idempotent: it revokes before it grants. */
export function grantStatements(): string[] {
  const groups = [ROLES.mcp, ROLES.admin].map(ident);
  const out: string[] = [];
  for (const [table, perms] of Object.entries(ACCESS)) {
    out.push(`revoke all on table ${ident(table)} from public, ${groups.join(", ")}`);
    for (const group of ["mcp", "admin"] as const) {
      for (const p of perms[group] ?? []) {
        const col = COLUMN_PRIV.exec(p)?.[1];
        out.push(
          col
            ? `grant update (${ident(col)}) on ${ident(table)} to ${ident(ROLES[group])}`
            : `grant ${p} on ${ident(table)} to ${ident(ROLES[group])}`,
        );
      }
    }
  }
  for (const [seq, who] of Object.entries(SEQUENCES)) {
    out.push(`revoke all on sequence ${ident(seq)} from public, ${groups.join(", ")}`);
    for (const g of who)
      out.push(`grant usage, select on sequence ${ident(seq)} to ${ident(ROLES[g])}`);
  }
  return out;
}

/** Tables in the public schema that ACCESS has no decision for. */
export async function unmanagedTables(db: Db): Promise<string[]> {
  const rows = await db.query<{ t: string }>(
    "select tablename as t from pg_tables where schemaname = 'public' order by 1",
  );
  return rows.map((r) => r.t).filter((t) => !(t in ACCESS));
}

async function rolesMissing(db: Db): Promise<string[]> {
  const rows = await db.query<{ rolname: string }>(
    "select rolname from pg_roles where rolname = any($1)",
    [[ROLES.mcp, ROLES.admin]],
  );
  const have = new Set(rows.map((r) => r.rolname));
  return [ROLES.mcp, ROLES.admin].filter((r) => !have.has(r));
}

/** Run as the schema owner after every migration. Refuses to guess about an undecided table. */
export async function applyGrants(db: Db): Promise<{ statements: number }> {
  const missing = await rolesMissing(db);
  if (missing.length > 0) {
    throw new Error(`database roles missing (${missing.join(", ")}): run db-provision first`);
  }
  const undecided = await unmanagedTables(db);
  if (undecided.length > 0) {
    throw new Error(
      `no access decision for table(s): ${undecided.join(", ")} (add them to ACCESS)`,
    );
  }
  const statements = grantStatements();
  await db.exec(`begin;\n${statements.join(";\n")};\ncommit;`);
  return { statements: statements.length };
}

export interface ProvisionPasswords {
  mcp: string;
  admin: string;
  migrator: string;
}

const MIN_PASSWORD = 24;

/** Builds one statement with the server's own `format` (%I identifiers, %L literals) and runs it. */
async function ddl(db: Db, template: string, ...args: string[]): Promise<void> {
  const placeholders = args.map((_, i) => `$${String(i + 1)}::text`).join(", ");
  const tpl = `$${String(args.length + 1)}::text`;
  const rows = await db.query<{ stmt: string }>(
    `select format(${tpl}${args.length > 0 ? ", " : ""}${placeholders}) as stmt`,
    [...args, template],
  );
  const stmt = rows[0]?.stmt;
  if (!stmt) throw new Error("could not build a statement");
  await db.exec(stmt);
}

async function roleExists(db: Db, name: string): Promise<boolean> {
  return (await db.query("select 1 from pg_roles where rolname = $1", [name])).length > 0;
}

/**
 * One-time (and rotation) step for a database administrator with CREATEROLE: creates the two group
 * roles and the three login users, closes the database to everybody else and returns role NAMES
 * only. Passwords reach the server as bound parameters quoted by `format('%L')`; they appear in no
 * result, log or error message.
 */
export async function provisionRoles(db: Db, passwords: ProvisionPasswords): Promise<string[]> {
  const given: [string, string][] = [
    ["mcp", passwords.mcp],
    ["admin", passwords.admin],
    ["migrator", passwords.migrator],
  ];
  for (const [who, pw] of given) {
    if (pw.length < MIN_PASSWORD) {
      throw new Error(`${who} password: at least ${String(MIN_PASSWORD)} characters`);
    }
  }
  if (new Set(given.map(([, pw]) => pw)).size !== 3) {
    throw new Error("the three passwords must differ");
  }

  for (const group of [ROLES.mcp, ROLES.admin]) {
    if (!(await roleExists(db, group))) await ddl(db, "create role %I nologin", group);
  }
  const logins: [string, string, string | undefined][] = [
    [ROLES.mcpLogin, passwords.mcp, ROLES.mcp],
    [ROLES.adminLogin, passwords.admin, ROLES.admin],
    [ROLES.migrator, passwords.migrator, undefined],
  ];
  for (const [name, pw, group] of logins) {
    const verb = (await roleExists(db, name)) ? "alter" : "create";
    await ddl(
      db,
      `${verb} role %I login password %L nosuperuser nocreatedb nocreaterole`,
      name,
      pw,
    );
    if (group) await ddl(db, "grant %I to %I", group, name);
  }
  const current = (await db.query<{ db: string }>("select current_database() as db"))[0]?.db ?? "";
  await ddl(db, "revoke all on database %I from public", current);
  for (const name of [ROLES.mcpLogin, ROLES.adminLogin, ROLES.migrator]) {
    await ddl(db, "grant connect on database %I to %I", current, name);
  }
  // Schema level belongs to the administrator: the migrator is not the schema owner and could not
  // pass these on.
  await ddl(db, "grant create, usage on schema public to %I", ROLES.migrator);
  await db.exec("revoke create on schema public from public");
  for (const group of [ROLES.mcp, ROLES.admin]) {
    await ddl(db, "grant usage on schema public to %I", group);
  }
  return [ROLES.mcp, ROLES.admin, ROLES.mcpLogin, ROLES.adminLogin, ROLES.migrator];
}
