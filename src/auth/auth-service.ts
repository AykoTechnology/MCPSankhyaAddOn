import type { Db } from "../db/db.js";
import { type Grants, type ProfileToolRow, mergeGrants } from "../policy/grants.js";
import { hashToken, looksLikeToken } from "./tokens.js";

export interface Principal {
  userId: string;
  upn: string;
  tokenId: string;
  grants: Grants;
}

type Clock = () => number;

class TtlCache<V> {
  private readonly items = new Map<string, { value: V; until: number }>();
  constructor(
    private readonly ttlMs: number,
    private readonly now: Clock,
    private readonly maxSize = 10_000,
  ) {}
  get(key: string): V | undefined {
    const hit = this.items.get(key);
    if (!hit) return undefined;
    if (hit.until <= this.now()) {
      this.items.delete(key);
      return undefined;
    }
    return hit.value;
  }
  set(key: string, value: V): void {
    if (this.items.size >= this.maxSize) this.items.clear();
    this.items.set(key, { value, until: this.now() + this.ttlMs });
  }
  clear(): void {
    this.items.clear();
  }
}

export interface AuthOptions {
  /** Max staleness of a token check: bounds how long a revocation takes to apply. */
  tokenCacheMs?: number;
  policyCacheMs?: number;
  now?: Clock;
}

interface TokenRow {
  token_id: string;
  user_id: string;
  upn: string;
}

/**
 * Turns a bearer token into a Principal. A revoked token or disabled user stops working within
 * `tokenCacheMs`; profile changes apply within `policyCacheMs`. Policy read errors keep the last
 * good policy but never fall open: with no policy at all the request is refused.
 */
export class AuthService {
  private readonly tokens: TtlCache<TokenRow | null>;
  private readonly policies: TtlCache<Grants>;
  private readonly lastGood = new Map<string, Grants>();
  private readonly touched = new Map<string, number>();
  private readonly now: Clock;

  constructor(
    private readonly db: Db,
    private readonly catalog: ReadonlyMap<string, readonly string[]>,
    options: AuthOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.tokens = new TtlCache(options.tokenCacheMs ?? 15_000, this.now);
    this.policies = new TtlCache(options.policyCacheMs ?? 30_000, this.now);
  }

  /** `null` = not authenticated. Never throws for a bad credential. */
  async authenticate(bearer: string): Promise<Principal | null> {
    if (!looksLikeToken(bearer)) return null;
    const hash = hashToken(bearer);

    let row = this.tokens.get(hash);
    if (row === undefined) {
      const rows = await this.db.query<TokenRow>(
        `select t.id as token_id, t.user_id, u.upn
           from tokens t join users u on u.id = t.user_id
          where t.token_hash = $1 and t.revoked_at is null
            and t.expires_at > now() and u.status = 'active'`,
        [hash],
      );
      row = rows[0] ?? null;
      this.tokens.set(hash, row);
    }
    if (!row) return null;

    this.recordUse(row.token_id);
    const grants = await this.grantsFor(row.user_id);
    return { userId: row.user_id, upn: row.upn, tokenId: row.token_id, grants };
  }

  /** Called after an admin change so the next request sees it without waiting for the TTL. */
  invalidate(): void {
    this.tokens.clear();
    this.policies.clear();
  }

  private async grantsFor(userId: string): Promise<Grants> {
    const cached = this.policies.get(userId);
    if (cached) return cached;
    try {
      const rows = await this.db.query<ProfileToolRow>(
        `select pt.tool_name, pt.fields, pt.masks, pt.max_records
           from profile_tools pt
           join assignments a on a.profile_id = pt.profile_id
          where (a.subject_type = 'user' and a.subject_id = $1)
             or (a.subject_type = 'group' and a.subject_id in
                  (select group_id from user_groups where user_id::text = $1))`,
        [userId],
      );
      const grants = mergeGrants(rows, this.catalog);
      this.policies.set(userId, grants);
      this.lastGood.set(userId, grants);
      return grants;
    } catch {
      return this.lastGood.get(userId) ?? new Map();
    }
  }

  private recordUse(tokenId: string): void {
    const last = this.touched.get(tokenId) ?? 0;
    if (this.now() - last < 60_000) return;
    this.touched.set(tokenId, this.now());
    void this.db
      .query("update tokens set last_used_at = now() where id::text = $1", [tokenId])
      .catch(() => undefined);
  }
}
