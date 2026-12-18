import { createHmac, randomBytes } from "node:crypto";
import { type WriteStream, createWriteStream } from "node:fs";
import type { Logger } from "pino";

export interface AuditEvent {
  tool: string;
  actor: string;
  filters: unknown;
  records: number;
  bytes: number;
  truncated: boolean;
  cacheHit?: boolean;
  outcome: "ok" | "error";
  errorCode?: string;
  latencyMs: number;
  /** Active trace id, to jump from an audit line to its trace ("" when tracing is off). */
  traceId?: string;
}

/** Where finished audit lines go. */
export interface AuditSink {
  write(line: string): void;
  close(): Promise<void>;
}

/**
 * Append-only file sink (JSON lines, mode 0600). Rotation, retention and immutability belong to
 * the platform (e.g. a mounted volume shipped to write-once storage), not to the process.
 */
export function fileAuditSink(path: string): AuditSink {
  const stream: WriteStream = createWriteStream(path, { flags: "a", mode: 0o600 });
  return {
    write: (line) => void stream.write(`${line}\n`),
    close: () => new Promise((resolve) => stream.end(resolve)),
  };
}

/** Reserved value of AUDIT_LOG_FILE: the audit stream goes to this process's stdout. */
export const AUDIT_STDOUT = "stdout";

/**
 * One JSON line per call on stdout, for platforms that ship container output to write-once storage
 * (a Kubernetes log pipeline). Lines are told apart from the application log by `"stream":"audit"`.
 * Nothing is buffered by the process, so a restart loses no line that was already written.
 */
export function stdoutAuditSink(): AuditSink {
  return {
    write: (line) => void process.stdout.write(`${line}\n`),
    close: () => Promise.resolve(),
  };
}

/** The sink AUDIT_LOG_FILE asks for: a file path, the reserved `stdout`, or none. */
export function auditSinkFor(target: string | undefined): AuditSink | undefined {
  if (!target) return undefined;
  return target === AUDIT_STDOUT ? stdoutAuditSink() : fileAuditSink(target);
}

/**
 * Audit trail. Filters are stored only as an HMAC so "who looked up CPF X" can be answered by
 * recomputing the HMAC, without keeping the CPF anywhere. With a sink the trail is a stream of its
 * own (never mixed into the application log); without one it falls back to the logger.
 */
export class Auditor {
  private readonly key: Buffer;

  constructor(
    private readonly logger: Logger,
    hmacKey?: string,
    private readonly sink?: AuditSink,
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
    const entry = {
      stream: "audit",
      ts: new Date().toISOString(),
      ...rest,
      filtersHash: this.hashFilters(filters),
    };
    if (this.sink) {
      this.sink.write(JSON.stringify(entry));
      return;
    }
    this.logger.info({ audit: true, ...entry }, "tool call");
  }

  close(): Promise<void> {
    return this.sink?.close() ?? Promise.resolve();
  }
}
