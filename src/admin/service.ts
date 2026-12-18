import type { Db } from "../db/db.js";
import {
  DEFAULT_TOKEN_DAYS,
  MAX_TOKEN_DAYS,
  generateToken,
  hashToken,
  tokenPrefix,
} from "../auth/tokens.js";
import { type Grants, MASK_KINDS, type MaskKind, mergeGrants } from "../policy/grants.js";
import { loadGrantRows } from "../policy/store.js";

export class AdminError extends Error {}

/** Active (not revoked, not expired) tokens one user may hold at the same time. */
export const MAX_ACTIVE_TOKENS = 5;

export interface ProfileToolInput {
  tool: string;
  fields: string[];
  maxRecords?: number;
  masks?: Record<string, MaskKind>;
}

export interface ProfileView {
  name: string;
  description: string;
  tools: ProfileToolInput[];
}

export interface UserAccess {
  id: string;
  upn: string;
  displayName: string | null;
  status: string;
  disabledReason: string | null;
  profiles: { name: string; via: string; subject: string }[];
  /** Effective access after merging every assigned profile; empty means no tools at all. */
  grants: Grants;
}

export interface UserInput {
  tenantId: string;
  oid: string;
  upn: string;
  displayName?: string;
}

/**
 * Every write the management UI (phase 1B) will perform. Business rules live here so the CLI, the
 * UI and the tests share one path. `catalog` is the code-declared boundary: profiles can only pick
 * columns a tool declares, so the UI can never widen what a tool is able to return.
 */
export class AdminService {
  constructor(
    private readonly db: Db,
    private readonly catalog: ReadonlyMap<string, readonly string[]>,
    private readonly onChange: () => void = () => undefined,
  ) {}

  private async audit(
    actor: string,
    action: string,
    target: string,
    detail: object = {},
  ): Promise<void> {
    await this.db.query(
      "insert into audit_log (actor, action, target, detail) values ($1, $2, $3, $4)",
      [actor, action, target, JSON.stringify(detail)],
    );
  }

  /** Lets the management UI record its own events (login, denied login) in the same trail. */
  recordEvent(actor: string, action: string, target: string, detail: object = {}): Promise<void> {
    return this.audit(actor, action, target, detail);
  }

  /** Read-only listings for the management UI. Capped: the UI is not a data export. */
  listUsers(limit = 200): Promise<Record<string, unknown>[]> {
    return this.db.query(
      `select u.id, u.upn, u.display_name, u.status, u.disabled_reason, u.synced_at,
              (select count(*)::int from user_groups g where g.user_id = u.id) as groups,
              (select count(*)::int from tokens t
                 where t.user_id = u.id and t.revoked_at is null and t.expires_at > now()) as active_tokens
         from users u order by u.upn limit $1`,
      [limit],
    );
  }

  listProfiles(limit = 200): Promise<Record<string, unknown>[]> {
    return this.db.query(
      `select p.id, p.name, p.description, p.updated_by, p.updated_at,
              (select count(*)::int from profile_tools t where t.profile_id = p.id) as tools,
              (select count(*)::int from assignments a where a.profile_id = p.id) as assignments
         from profiles p order by p.name limit $1`,
      [limit],
    );
  }

  /** One profile with its tools, for the editor. Undefined when it does not exist. */
  async getProfile(name: string): Promise<ProfileView | undefined> {
    const rows = await this.db.query<{ id: string; name: string; description: string }>(
      "select id, name, description from profiles where name = $1",
      [name],
    );
    const profile = rows[0];
    if (!profile) return undefined;
    const tools = await this.db.query<{
      tool_name: string;
      fields: unknown;
      masks: unknown;
      max_records: number | null;
    }>(
      "select tool_name, fields, masks, max_records from profile_tools where profile_id::text = $1 order by tool_name",
      [profile.id],
    );
    return {
      name: profile.name,
      description: profile.description,
      tools: tools.map((t) => ({
        tool: t.tool_name,
        fields: Array.isArray(t.fields)
          ? t.fields.filter((f): f is string => typeof f === "string")
          : [],
        ...(t.max_records !== null ? { maxRecords: t.max_records } : {}),
        masks: Object.fromEntries(
          Object.entries((t.masks ?? {}) as Record<string, unknown>).filter(
            (e): e is [string, MaskKind] =>
              typeof e[1] === "string" && MASK_KINDS.includes(e[1] as MaskKind),
          ),
        ),
      })),
    };
  }

  /** A user with how access reaches them and what they effectively get (same merge as /mcp). */
  async userAccess(userId: string): Promise<UserAccess | undefined> {
    const users = await this.db.query<{
      id: string;
      upn: string;
      display_name: string | null;
      status: string;
      disabled_reason: string | null;
    }>("select id, upn, display_name, status, disabled_reason from users where id::text = $1", [
      userId,
    ]);
    const user = users[0];
    if (!user) return undefined;
    const profiles = await this.db.query<{ name: string; via: string; subject: string }>(
      `select p.name, a.subject_type as via, a.subject_id as subject
         from assignments a join profiles p on p.id = a.profile_id
        where (a.subject_type = 'user' and a.subject_id = $1)
           or (a.subject_type = 'group' and a.subject_id in
                (select group_id from user_groups where user_id::text = $1))
        order by p.name`,
      [userId],
    );
    const grants = mergeGrants(await loadGrantRows(this.db, userId), this.catalog);
    return {
      id: user.id,
      upn: user.upn,
      displayName: user.display_name,
      status: user.status,
      disabledReason: user.disabled_reason,
      profiles,
      grants,
    };
  }

  /** Entra groups the service knows (from synced memberships or an assignment). */
  listGroups(limit = 200): Promise<Record<string, unknown>[]> {
    return this.db.query(
      `select g.group_id,
              (select count(*)::int from user_groups m where m.group_id = g.group_id) as members,
              (select count(*)::int from assignments a
                 where a.subject_type = 'group' and a.subject_id = g.group_id) as profiles
         from (select group_id from user_groups
               union select subject_id from assignments where subject_type = 'group') g
        order by g.group_id limit $1`,
      [limit],
    );
  }

  /** Profile names assigned straight to a user or to a group. */
  async assignedProfiles(subject: { type: "user" | "group"; id: string }): Promise<string[]> {
    const rows = await this.db.query<{ name: string }>(
      `select p.name from assignments a join profiles p on p.id = a.profile_id
        where a.subject_type = $1 and a.subject_id = $2 order by p.name`,
      [subject.type, subject.id],
    );
    return rows.map((r) => r.name);
  }

  async groupMembers(groupId: string): Promise<number> {
    const rows = await this.db.query<{ n: number }>(
      "select count(*)::int as n from user_groups where group_id = $1",
      [groupId],
    );
    return rows[0]?.n ?? 0;
  }

  /** Who holds a profile, for the editor page. */
  async profileAssignees(
    name: string,
  ): Promise<{ users: { id: string; upn: string }[]; groups: string[] }> {
    const users = await this.db.query<{ id: string; upn: string }>(
      `select u.id, u.upn from assignments a
         join profiles p on p.id = a.profile_id
         join users u on a.subject_type = 'user' and u.id::text = a.subject_id
        where p.name = $1 order by u.upn`,
      [name],
    );
    const groups = await this.db.query<{ subject_id: string }>(
      `select a.subject_id from assignments a join profiles p on p.id = a.profile_id
        where p.name = $1 and a.subject_type = 'group' order by a.subject_id`,
      [name],
    );
    return { users, groups: groups.map((g) => g.subject_id) };
  }

  /**
   * Enable/disable from the UI. An account the directory sync disabled (it left the Entra groups
   * or was disabled there) is not re-enabled here: the sync would only undo it, so the fix belongs
   * in Entra.
   */
  async setUserStatusAsAdmin(
    userId: string,
    status: "active" | "disabled",
    actor: string,
  ): Promise<void> {
    const rows = await this.db.query<{ status: string; disabled_reason: string | null }>(
      "select status, disabled_reason from users where id::text = $1",
      [userId],
    );
    const user = rows[0];
    if (!user) throw new AdminError("There is no such user.");
    if (status === "active" && user.status === "disabled" && user.disabled_reason === "entra") {
      throw new AdminError(
        "This account was disabled by the directory sync: restore it in Entra, not here.",
      );
    }
    if (user.status === status) return;
    await this.setUserStatus(userId, status, actor, "admin");
  }

  async overview(): Promise<Record<string, number>> {
    const [row] = await this.db.query<Record<string, number>>(
      `select (select count(*)::int from users) as users,
              (select count(*)::int from users where status = 'active') as active_users,
              (select count(*)::int from profiles) as profiles,
              (select count(*)::int from tokens where revoked_at is null and expires_at > now()) as active_tokens`,
    );
    return row ?? {};
  }

  async upsertUser(input: UserInput, actor: string): Promise<string> {
    const rows = await this.db.query<{ id: string }>(
      `insert into users (tenant_id, entra_oid, upn, display_name, synced_at)
       values ($1, $2, $3, $4, now())
       on conflict (tenant_id, entra_oid)
       do update set upn = excluded.upn, display_name = excluded.display_name, synced_at = now()
       returning id`,
      [input.tenantId, input.oid, input.upn, input.displayName ?? null],
    );
    const id = rows[0]?.id as string;
    await this.audit(actor, "user.upsert", id);
    return id;
  }

  /** Mirrors Entra: a disabled/removed account stops authenticating within the cache TTL. */
  async setUserStatus(
    userId: string,
    status: "active" | "disabled",
    actor: string,
    reason: "entra" | "admin" = "admin",
  ): Promise<void> {
    await this.db.query("update users set status = $2, disabled_reason = $3 where id::text = $1", [
      userId,
      status,
      status === "disabled" ? reason : null,
    ]);
    await this.audit(actor, "user.status", userId, { status, reason });
    this.onChange();
  }

  async setUserGroups(userId: string, groupIds: readonly string[], actor: string): Promise<void> {
    await this.db.query("delete from user_groups where user_id::text = $1", [userId]);
    for (const g of groupIds) {
      await this.db.query("insert into user_groups (user_id, group_id) values ($1::uuid, $2)", [
        userId,
        g,
      ]);
    }
    await this.audit(actor, "user.groups", userId, { count: groupIds.length });
    this.onChange();
  }

  /** Creates or replaces a profile (full replacement of its tools). */
  async saveProfile(
    name: string,
    description: string,
    tools: readonly ProfileToolInput[],
    actor: string,
  ): Promise<string> {
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(name)) {
      throw new AdminError(
        "Profile name must be lowercase letters, digits and dashes (2-63 chars).",
      );
    }
    for (const t of tools) this.validateTool(t);

    const rows = await this.db.query<{ id: string }>(
      `insert into profiles (name, description, updated_by) values ($1, $2, $3)
       on conflict (name) do update set description = excluded.description,
         updated_by = excluded.updated_by, updated_at = now()
       returning id`,
      [name, description, actor],
    );
    const id = rows[0]?.id as string;
    await this.db.query("delete from profile_tools where profile_id::text = $1", [id]);
    for (const t of tools) {
      await this.db.query(
        `insert into profile_tools (profile_id, tool_name, fields, masks, max_records)
         values ($1::uuid, $2, $3::jsonb, $4::jsonb, $5)`,
        [id, t.tool, JSON.stringify(t.fields), JSON.stringify(t.masks ?? {}), t.maxRecords ?? null],
      );
    }
    await this.audit(actor, "profile.save", name, { tools: tools.map((t) => t.tool) });
    this.onChange();
    return id;
  }

  private validateTool(t: ProfileToolInput): void {
    const columns = this.catalog.get(t.tool);
    if (!columns) throw new AdminError(`Unknown tool: ${t.tool}.`);
    if (t.fields.length === 0) throw new AdminError(`Tool ${t.tool}: grant at least one field.`);
    for (const f of t.fields) {
      if (!columns.includes(f)) throw new AdminError(`Tool ${t.tool} has no field "${f}".`);
    }
    for (const [f, kind] of Object.entries(t.masks ?? {})) {
      // "contacts.email" masks a child column of the granted "contacts" field.
      if (!t.fields.includes(f.split(".")[0] ?? f)) {
        throw new AdminError(`Tool ${t.tool}: mask on ungranted field "${f}".`);
      }
      if (!MASK_KINDS.includes(kind)) {
        throw new AdminError(`Tool ${t.tool}: unknown mask ${JSON.stringify(kind)}.`);
      }
    }
    if (
      t.maxRecords !== undefined &&
      !(Number.isInteger(t.maxRecords) && t.maxRecords >= 1 && t.maxRecords <= 100)
    ) {
      throw new AdminError(`Tool ${t.tool}: maxRecords must be 1-100.`);
    }
  }

  /** Users are uuids that exist; groups are Entra object ids (GUIDs), stored lowercase. */
  private async checkSubject(
    subject: { type: "user" | "group"; id: string },
    mustExist: boolean,
  ): Promise<{ type: "user" | "group"; id: string }> {
    const id = subject.id.trim().toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
      throw new AdminError(
        subject.type === "user"
          ? "A user id is a uuid."
          : "A group id is an Entra object id (GUID).",
      );
    }
    if (subject.type === "user" && mustExist) {
      const rows = await this.db.query("select 1 from users where id::text = $1", [id]);
      if (rows.length === 0) throw new AdminError("There is no such user.");
    }
    return { type: subject.type, id };
  }

  async assign(
    rawSubject: { type: "user" | "group"; id: string },
    profileName: string,
    actor: string,
  ): Promise<void> {
    const subject = await this.checkSubject(rawSubject, true);
    const profile = await this.db.query<{ id: string }>("select id from profiles where name = $1", [
      profileName,
    ]);
    if (!profile[0]) throw new AdminError(`Unknown profile: ${profileName}.`);
    await this.db.query(
      `insert into assignments (subject_type, subject_id, profile_id) values ($1, $2, $3::uuid)
       on conflict do nothing`,
      [subject.type, subject.id, profile[0].id],
    );
    await this.audit(actor, "assignment.add", `${subject.type}:${subject.id}`, {
      profile: profileName,
    });
    this.onChange();
  }

  async unassign(
    rawSubject: { type: "user" | "group"; id: string },
    profileName: string,
    actor: string,
  ): Promise<void> {
    const subject = await this.checkSubject(rawSubject, false);
    await this.db.query(
      `delete from assignments where subject_type = $1 and subject_id = $2
         and profile_id = (select id from profiles where name = $3)`,
      [subject.type, subject.id, profileName],
    );
    await this.audit(actor, "assignment.remove", `${subject.type}:${subject.id}`, {
      profile: profileName,
    });
    this.onChange();
  }

  /** Returns the plaintext token ONCE; only its hash is stored. */
  async createToken(
    userId: string,
    label: string,
    days: number = DEFAULT_TOKEN_DAYS,
    actor: string,
  ): Promise<{ id: string; token: string; expiresAt: string }> {
    if (!Number.isInteger(days) || days < 1 || days > MAX_TOKEN_DAYS) {
      throw new AdminError(`Token lifetime must be 1-${MAX_TOKEN_DAYS} days.`);
    }
    if (label.trim().length === 0 || label.length > 80)
      throw new AdminError("Token label is required (max 80).");
    const user = await this.db.query<{ status: string }>(
      "select status from users where id::text = $1",
      [userId],
    );
    if (user[0]?.status !== "active") throw new AdminError("User not found or disabled.");

    const active = await this.db.query<{ n: number }>(
      `select count(*)::int as n from tokens
        where user_id::text = $1 and revoked_at is null and expires_at > now()`,
      [userId],
    );
    if ((active[0]?.n ?? 0) >= MAX_ACTIVE_TOKENS) {
      throw new AdminError(
        `At most ${String(MAX_ACTIVE_TOKENS)} active tokens per user: revoke one first.`,
      );
    }

    const token = generateToken();
    const rows = await this.db.query<{ id: string; expires_at: string }>(
      `insert into tokens (user_id, label, prefix, token_hash, expires_at, created_by)
       values ($1::uuid, $2, $3, $4, now() + ($5 || ' days')::interval, $6)
       returning id, expires_at`,
      [userId, label.trim(), tokenPrefix(token), hashToken(token), String(days), actor],
    );
    const row = rows[0] as { id: string; expires_at: string };
    await this.audit(actor, "token.create", row.id, { userId, label: label.trim(), days });
    return { id: row.id, token, expiresAt: new Date(row.expires_at).toISOString() };
  }

  async revokeToken(tokenId: string, actor: string): Promise<boolean> {
    const rows = await this.db.query(
      "update tokens set revoked_at = now() where id::text = $1 and revoked_at is null returning id",
      [tokenId],
    );
    await this.audit(actor, "token.revoke", tokenId);
    this.onChange();
    return rows.length > 0;
  }

  /**
   * Revokes a token only if it belongs to `userId`, so a token id taken from anywhere else (another
   * user, a guessed uuid) can never be revoked through someone else's page or session.
   */
  async revokeUserToken(
    userId: string,
    tokenId: string,
    actor: string,
    by: "self" | "admin",
  ): Promise<boolean> {
    const rows = await this.db.query(
      `update tokens set revoked_at = now()
        where id::text = $1 and user_id::text = $2 and revoked_at is null returning id`,
      [tokenId, userId],
    );
    if (rows.length === 0) return false;
    await this.audit(actor, "token.revoke", tokenId, { userId, by });
    this.onChange();
    return true;
  }

  /** The MCP user for an Entra account, if the directory sync created one. */
  async findUserByOid(
    tenantId: string,
    oid: string,
  ): Promise<{ id: string; status: string } | undefined> {
    const rows = await this.db.query<{ id: string; status: string }>(
      "select id, status from users where tenant_id = $1 and entra_oid = $2",
      [tenantId, oid],
    );
    return rows[0];
  }

  async revokeAllTokens(userId: string, actor: string): Promise<number> {
    const rows = await this.db.query(
      "update tokens set revoked_at = now() where user_id::text = $1 and revoked_at is null returning id",
      [userId],
    );
    await this.audit(actor, "token.revoke_all", userId, { count: rows.length });
    this.onChange();
    return rows.length;
  }

  listTokens(userId: string): Promise<Record<string, unknown>[]> {
    return this.db.query(
      `select id, label, prefix, expires_at, revoked_at, last_used_at, created_at
         from tokens where user_id::text = $1 order by created_at desc`,
      [userId],
    );
  }
}
