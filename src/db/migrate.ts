import type { Db } from "./db.js";

/** Append-only. Never edit an applied migration: add a new one. */
export const MIGRATIONS: readonly { id: string; sql: string }[] = [
  {
    id: "001_init",
    sql: `
create table users (
  id           uuid primary key default gen_random_uuid(),
  tenant_id    text not null,
  entra_oid    text not null,
  upn          text not null,
  display_name text,
  status       text not null default 'active' check (status in ('active', 'disabled')),
  synced_at    timestamptz,
  created_at   timestamptz not null default now(),
  unique (tenant_id, entra_oid)
);

create table user_groups (
  user_id  uuid not null references users (id) on delete cascade,
  group_id text not null,
  primary key (user_id, group_id)
);

create table profiles (
  id          uuid primary key default gen_random_uuid(),
  name        text not null unique check (name ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  description text not null default '',
  updated_by  text not null,
  updated_at  timestamptz not null default now()
);

create table profile_tools (
  profile_id  uuid not null references profiles (id) on delete cascade,
  tool_name   text not null,
  fields      jsonb not null,
  masks       jsonb not null default '{}'::jsonb,
  max_records integer check (max_records is null or max_records between 1 and 100),
  primary key (profile_id, tool_name)
);

create table assignments (
  id           uuid primary key default gen_random_uuid(),
  subject_type text not null check (subject_type in ('user', 'group')),
  subject_id   text not null,
  profile_id   uuid not null references profiles (id) on delete cascade,
  unique (subject_type, subject_id, profile_id)
);

create table tokens (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references users (id) on delete cascade,
  label        text not null,
  prefix       text not null,
  token_hash   text not null unique,
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  last_used_at timestamptz,
  created_by   text not null,
  created_at   timestamptz not null default now()
);
create index tokens_user_idx on tokens (user_id);

create table audit_log (
  id     bigserial primary key,
  at     timestamptz not null default now(),
  actor  text not null,
  action text not null,
  target text not null,
  detail jsonb not null default '{}'::jsonb
);
`,
  },
  {
    id: "002_user_disabled_reason",
    sql: `
-- Why a user is disabled: only Entra-driven disables are lifted automatically by the sync;
-- an administrator's decision is never overridden by it.
alter table users add column disabled_reason text check (disabled_reason in ('entra', 'admin'));
`,
  },
  {
    id: "003_admin_ui_sessions",
    sql: `
-- Management UI (phase 1B). Only SHA-256 of the cookie values is stored, never the values.
create table admin_login_states (
  state_hash text primary key,
  nonce      text not null,
  verifier   text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create table admin_sessions (
  id_hash      text primary key,
  subject      text not null,
  oid          text,
  upn          text not null,
  display_name text,
  csrf         text not null,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at   timestamptz not null
);
create index admin_sessions_expires_idx on admin_sessions (expires_at);
`,
  },
  {
    id: "004_admin_ui_roles",
    sql: `
-- Roles of the management UI: 'admin' (manage profiles/users) and 'user' (own tokens only).
-- user_id links the session to the MCP user (a synced Entra account) when there is one.
alter table admin_sessions add column role text not null default 'admin' check (role in ('admin', 'user'));
alter table admin_sessions add column user_id uuid references users (id) on delete cascade;
`,
  },
  {
    id: "005_profile_change_requests",
    sql: `
-- Second-person approval (ADR-0008): a profile change that releases more sensitive data waits here
-- until a DIFFERENT administrator approves it. base_hash ties the request to the profile it was
-- written against, so a stale request cannot overwrite a newer edit.
create table profile_change_requests (
  id                uuid primary key default gen_random_uuid(),
  profile_name      text not null check (profile_name ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  description       text not null default '',
  tools             jsonb not null,
  base_hash         text not null,
  reasons           jsonb not null,
  requested_by      text not null,
  requested_subject text not null,
  requested_at      timestamptz not null default now(),
  status            text not null default 'pending'
                      check (status in ('pending', 'approved', 'rejected', 'cancelled')),
  decided_by        text,
  decided_subject   text,
  decided_at        timestamptz,
  note              text
);
create unique index profile_change_requests_one_pending
  on profile_change_requests (profile_name) where status = 'pending';
create index profile_change_requests_status_idx on profile_change_requests (status, requested_at);
`,
  },
  {
    id: "006_sync_leases",
    sql: `
-- One replica at a time runs the directory sync (the UI may have several). The lease expires on its
-- own, so a replica that dies mid-run does not block the next one for long.
create table sync_leases (
  name       text primary key,
  holder     text not null,
  expires_at timestamptz not null
);
`,
  },
];

export async function migrate(db: Db): Promise<string[]> {
  await db.exec(
    "create table if not exists schema_migrations (id text primary key, applied_at timestamptz not null default now())",
  );
  const done = new Set(
    (await db.query<{ id: string }>("select id from schema_migrations")).map((r) => r.id),
  );
  const applied: string[] = [];
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    await db.exec(
      `begin;\n${m.sql}\ninsert into schema_migrations (id) values ('${m.id}');\ncommit;`,
    );
    applied.push(m.id);
  }
  return applied;
}

/**
 * Migrations not applied yet, without changing anything: what a process that must not hold DDL
 * rights (the data plane in uat/prd) uses to refuse to start on a half-migrated database.
 */
export async function pendingMigrations(db: Db): Promise<string[]> {
  const exists = await db.query<{ ok: boolean }>(
    "select to_regclass('schema_migrations') is not null as ok",
  );
  if (!exists[0]?.ok) return MIGRATIONS.map((m) => m.id);
  const done = new Set(
    (await db.query<{ id: string }>("select id from schema_migrations")).map((r) => r.id),
  );
  return MIGRATIONS.filter((m) => !done.has(m.id)).map((m) => m.id);
}
