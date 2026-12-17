export interface Authenticator {
  login(): Promise<string>;
  logout(session: string): Promise<void>;
}

interface Current {
  id: string;
  createdAt: number;
}

/**
 * Owns the technical Sankhya session. Guarantees:
 * - single-flight: concurrent callers share one in-progress login;
 * - proactive renewal once the session is older than `maxAgeMs`;
 * - reactive renewal via `invalidate(id)` (a stale id never kills a fresher session);
 * - the session id never leaves this class except to the Sankhya client.
 */
export class SessionManager {
  private current: Current | undefined;
  private inflight: Promise<Current> | undefined;

  constructor(
    private readonly auth: Authenticator,
    private readonly maxAgeMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<string> {
    const cur = this.current;
    if (cur && this.now() - cur.createdAt < this.maxAgeMs) return cur.id;
    return (await this.renew()).id;
  }

  /** Drops `id` if it is still the active session. */
  invalidate(id: string): void {
    if (this.current?.id === id) this.current = undefined;
  }

  async close(): Promise<void> {
    const cur = this.current;
    this.current = undefined;
    if (cur) {
      try {
        await this.auth.logout(cur.id);
      } catch {
        // Best effort: the session expires on its own.
      }
    }
  }

  private renew(): Promise<Current> {
    this.inflight ??= this.auth
      .login()
      .then((id) => {
        const created = { id, createdAt: this.now() };
        this.current = created;
        return created;
      })
      .finally(() => {
        this.inflight = undefined;
      });
    return this.inflight;
  }
}
