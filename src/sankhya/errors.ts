export type ErrorCode =
  "INVALID_INPUT" | "ACCESS_DENIED" | "RATE_LIMITED" | "ERP_UNAVAILABLE" | "ERP_REJECTED";

/**
 * Error safe to show to the model. `message` is public and written so the model can correct
 * itself; `detail` is for logs only and never leaves the process.
 */
export class ToolError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

/** Upstream rejected the session (expired/invalid). Triggers a single re-login. */
export class SessionExpiredError extends Error {
  /** `detail` is for logs only (the ERP's own wording), like ToolError.detail. */
  constructor(readonly detail?: string) {
    super("Sankhya session expired");
    this.name = "SessionExpiredError";
  }
}
