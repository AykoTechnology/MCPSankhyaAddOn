import { createHmac, randomBytes } from "node:crypto";
import type { Logger } from "pino";

export interface AuditEvent {
  tool: string;
  actor: string;
  filters: unknown;
  records: number;
  bytes: number;
  truncated: boolean;
  outcome: "ok" | "error";
  errorCode?: string;
  latencyMs: number;
}

/**
 * Audit trail. Filters are stored only as an HMAC so "who looked up CPF X" can be answered by
 * recomputing the HMAC, without keeping the CPF in logs. Phase 0 writes to the logger; Phase 1
 * moves it to an append-only stream.
 */
export class Auditor {
  private readonly key: Buffer;

  constructor(
    private readonly logger: Logger,
    hmacKey?: string,
  ) {
    if (hmacKey) {
      this.key = Buffer.from(hmacKey);
    } else {
      this.key = randomBytes(32);
      logger.warn("AUDIT_HMAC_KEY not set: filter hashes are not stable across restarts");
    }
  }

  hashFilters(filters: unknown): string {
    return createHmac("sha256", this.key)
      .update(JSON.stringify(filters))
      .digest("hex")
      .slice(0, 32);
  }

  record(event: AuditEvent): void {
    const { filters, ...rest } = event;
    this.logger.info({ audit: true, ...rest, filtersHash: this.hashFilters(filters) }, "tool call");
  }
}
