import type { Dispatcher } from "undici";
import type { Logger } from "pino";
import type { AppConfig } from "../config/env.js";
import { extractSessionId } from "./envelope.js";
import { SessionExpiredError, ToolError } from "./errors.js";
import { postJson } from "./http.js";
import type { Authenticator } from "./session-manager.js";

/** MobileLoginSP.login / logout on the native Sankhya context (/mge/service.sbr). */
export class SankhyaAuthenticator implements Authenticator {
  constructor(
    private readonly config: AppConfig,
    private readonly dispatcher: Dispatcher,
    private readonly logger?: Logger,
  ) {}

  /** The ERP's own reason (e.g. rejected credentials), logged without ever echoing a secret. */
  private logFailure(error: unknown): void {
    if (!this.logger) return;
    if (!(error instanceof ToolError) && !(error instanceof SessionExpiredError)) return;
    const { user, password } = this.config.secrets;
    let reason = error.detail ?? "";
    for (const secret of [user, password]) {
      if (secret.length >= 4) reason = reason.split(secret).join("[REDACTED]");
    }
    this.logger.warn(
      {
        code: error instanceof ToolError ? error.code : "LOGIN_REFUSED",
        reason: reason.slice(0, 200),
        target: this.config.sankhya.baseUrl.host,
      },
      "sankhya login failed",
    );
  }

  private url(serviceName: string, session?: string): URL {
    const url = new URL(this.config.sankhya.loginPath, this.config.sankhya.baseUrl);
    url.searchParams.set("serviceName", serviceName);
    url.searchParams.set("outputType", "json");
    if (session) url.searchParams.set("mgeSession", session);
    return url;
  }

  async login(): Promise<string> {
    try {
      return await this.doLogin();
    } catch (error) {
      this.logFailure(error);
      // A refused login is not an "expired session": there is nothing to renew, so say so plainly.
      if (error instanceof SessionExpiredError) {
        throw new ToolError(
          "ERP_REJECTED",
          "The ERP refused the technical login.",
          error.detail ?? "login refused",
        );
      }
      throw error;
    }
  }

  private async doLogin(): Promise<string> {
    const payload = await postJson({
      url: this.url("MobileLoginSP.login"),
      headers: {},
      body: {
        requestBody: {
          NOMUSU: { $: this.config.secrets.user },
          INTERNO: { $: this.config.secrets.password },
        },
      },
      dispatcher: this.dispatcher,
      timeoutMs: this.config.sankhya.timeoutMs,
    });
    return extractSessionId(payload);
  }

  async logout(session: string): Promise<void> {
    await postJson({
      url: this.url("MobileLoginSP.logout", session),
      headers: {},
      body: { requestBody: {} },
      dispatcher: this.dispatcher,
      timeoutMs: this.config.sankhya.timeoutMs,
    });
  }
}
