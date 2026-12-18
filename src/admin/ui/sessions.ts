import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../../db/db.js";
import type { OidcIdentity } from "./oidc.js";

const LOGIN_TTL_MS = 10 * 60_000;
const TOUCH_EVERY_MS = 60_000;

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const random = (): string => randomBytes(32).toString("base64url");

export type UiRole = "admin" | "user";

export interface AdminSession {
  subject: string;
  upn: string;
  name: string;
  csrf: string;
  role: UiRole;
  /** The MCP user behind the session (an active, synced account), when there is one. */
  userId: string | undefined;
}

interface Limits {
  idleMs: number;
  maxMs: number;
}

/**
 * Login state and sessions live in the database (so a restart or another replica does not log
 * everyone out and a session can be revoked). Only the SHA-256 of each cookie value is stored: a
 * database leak does not hand out usable sessions.
 */
export class AdminSessions {
  constructor(
    private readonly db: Db,
    private readonly limits: Limits,
    private readonly now: () => number = Date.now,
  ) {}

  private at(ms: number): string {
    return new Date(ms).toISOString();
  }

  /** Starts a sign-in: random state (also bound to the browser by a cookie), nonce and PKCE verifier. */
  async beginLogin(): Promise<{ state: string; nonce: string; verifier: string }> {
    await this.purge();
    const login = { state: random(), nonce: random(), verifier: random() };
    await this.db.query(
      "insert into admin_login_states (state_hash, nonce, verifier, expires_at) values ($1, $2, $3, $4)",
      [sha256(login.state), login.nonce, login.verifier, this.at(this.now() + LOGIN_TTL_MS)],
    );
    return login;
  }

  /** Single use: a state can complete one sign-in, so a replayed callback finds nothing. */
  async consumeLogin(state: string): Promise<{ nonce: string; verifier: string } | undefined> {
    const rows = await this.db.query<{ nonce: string; verifier: string }>(
      `delete from admin_login_states where state_hash = $1 and expires_at > $2
       returning nonce, verifier`,
      [sha256(state), this.at(this.now())],
    );
    return rows[0];
  }

  /** A fresh id on every sign-in: nothing that existed before login survives it. */
  async create(
    identity: OidcIdentity,
    role: UiRole = "admin",
    userId?: string,
  ): Promise<{ cookie: string; csrf: string }> {
    const cookie = random();
    const csrf = random();
    const now = this.now();
    await this.db.query(
      `insert into admin_sessions
         (id_hash, subject, oid, upn, display_name, csrf, created_at, last_seen_at, expires_at, role, user_id)
       values ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10)`,
      [
        sha256(cookie),
        identity.subject,
        identity.oid ?? null,
        identity.upn,
        identity.name || null,
        csrf,
        this.at(now),
        this.at(now + this.limits.maxMs),
        role,
        userId ?? null,
      ],
    );
    return { cookie, csrf };
  }

  async lookup(cookie: string): Promise<AdminSession | undefined> {
    const rows = await this.db.query<{
      subject: string;
      upn: string;
      display_name: string | null;
      csrf: string;
      last_seen_at: Date | string;
      expires_at: Date | string;
      role: UiRole;
      user_id: string | null;
      user_status: string | null;
    }>(
      `select s.subject, s.upn, s.display_name, s.csrf, s.last_seen_at, s.expires_at,
              s.role, s.user_id, u.status as user_status
         from admin_sessions s left join users u on u.id = s.user_id
        where s.id_hash = $1`,
      [sha256(cookie)],
    );
    const row = rows[0];
    if (!row) return undefined;
    const now = this.now();
    const lastSeen = new Date(row.last_seen_at).getTime();
    if (new Date(row.expires_at).getTime() <= now || now - lastSeen > this.limits.idleMs) {
      await this.destroy(cookie);
      return undefined;
    }
    if (now - lastSeen > TOUCH_EVERY_MS) {
      await this.db.query("update admin_sessions set last_seen_at = $2 where id_hash = $1", [
        sha256(cookie),
        this.at(now),
      ]);
    }
    // A disabled account loses the UI at once; an admin whose user row is disabled keeps the admin
    // role but no longer has "my tokens".
    const active = row.user_id !== null && row.user_status === "active";
    if (row.role === "user" && !active) {
      await this.destroy(cookie);
      return undefined;
    }
    return {
      subject: row.subject,
      upn: row.upn,
      name: row.display_name ?? "",
      csrf: row.csrf,
      role: row.role,
      userId: active ? (row.user_id ?? undefined) : undefined,
    };
  }

  async destroy(cookie: string): Promise<void> {
    await this.db.query("delete from admin_sessions where id_hash = $1", [sha256(cookie)]);
  }

  private async purge(): Promise<void> {
    const now = this.at(this.now());
    await this.db.query("delete from admin_login_states where expires_at <= $1", [now]);
    await this.db.query("delete from admin_sessions where expires_at <= $1", [now]);
  }
}
