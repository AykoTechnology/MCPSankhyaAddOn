import { ToolError } from "./errors.js";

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
  /** A login the ERP refused, remembered so a wrong password is not retried on every call. */
  private refused: { error: ToolError; until: number } | undefined;

  constructor(
    private readonly auth: Authenticator,
    private readonly maxAgeMs: number,
    private readonly now: () => number = Date.now,
    private readonly loginCooldownMs: number = 0,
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
    // Repeated bad logins can lock the technical user in the ERP: after a refusal, fail fast for
    // the cool-down instead of trying again on every call. Transient errors are not remembered.
    if (this.refused && this.now() < this.refused.until) return Promise.reject(this.refused.error);
    this.refused = undefined;
    this.inflight ??= this.auth
      .login()
      .then((id) => {
        const created = { id, createdAt: this.now() };
        this.current = created;
        return created;
      })
      .catch((error: unknown) => {
        if (
          this.loginCooldownMs > 0 &&
          error instanceof ToolError &&
          error.code === "ERP_REJECTED"
        ) {
          this.refused = { error, until: this.now() + this.loginCooldownMs };
        }
        throw error;
      })
      .finally(() => {
        this.inflight = undefined;
      });
    return this.inflight;
  }
}
