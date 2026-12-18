import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../../db/db.js";
import type { OidcIdentity } from "./oidc.js";

const LOGIN_TTL_MS = 10 * 60_000;
const TOUCH_EVERY_MS = 60_000;

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const random = (): string => randomBytes(32).toString("base64url");

export interface AdminSession {
  subject: string;
  upn: string;
  name: string;
  csrf: string;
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
  async create(identity: OidcIdentity): Promise<{ cookie: string; csrf: string }> {
    const cookie = random();
    const csrf = random();
    const now = this.now();
    await this.db.query(
      `insert into admin_sessions
         (id_hash, subject, oid, upn, display_name, csrf, created_at, last_seen_at, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $7, $8)`,
      [
        sha256(cookie),
        identity.subject,
        identity.oid ?? null,
        identity.upn,
        identity.name || null,
        csrf,
        this.at(now),
        this.at(now + this.limits.maxMs),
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
    }>(
      `select subject, upn, display_name, csrf, last_seen_at, expires_at
         from admin_sessions where id_hash = $1`,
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
    return { subject: row.subject, upn: row.upn, name: row.display_name ?? "", csrf: row.csrf };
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
