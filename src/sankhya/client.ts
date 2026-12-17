import { ExponentialBackoff, bulkhead, handleWhen, retry, wrap } from "cockatiel";
import type { Dispatcher } from "undici";
import type { AppConfig } from "../config/env.js";
import { extractRecords } from "./envelope.js";
import { SessionExpiredError, ToolError } from "./errors.js";
import { postJson } from "./http.js";
import { type ServiceKey, resolveService } from "./services.js";
import type { SessionManager } from "./session-manager.js";

export type SankhyaRecord = Record<string, unknown>;

const isTransient = (e: unknown): boolean => e instanceof ToolError && e.code === "ERP_UNAVAILABLE";

/**
 * Calls Ayko Connect `*.Get` services. The service is chosen by key from the fixed table in
 * services.ts; nothing from tool input reaches the URL, the path or the service name.
 */
export class SankhyaClient {
  private readonly policy;

  constructor(
    private readonly config: AppConfig,
    private readonly sessions: SessionManager,
    private readonly dispatcher: Dispatcher,
  ) {
    const transientRetry = retry(handleWhen(isTransient), {
      maxAttempts: 1,
      backoff: new ExponentialBackoff({ initialDelay: 200, maxDelay: 600 }),
    });
    this.policy = wrap(bulkhead(config.sankhya.maxConcurrency, 16), transientRetry);
  }

  /** Runs one Get and returns its records. Re-logins at most once when the session expired. */
  get(service: ServiceKey, request: Record<string, unknown>): Promise<SankhyaRecord[]> {
    const serviceName = resolveService(service);
    return this.policy.execute(async () => {
      let session = await this.sessions.get();
      try {
        return await this.send(serviceName, session, request);
      } catch (error) {
        if (!(error instanceof SessionExpiredError)) throw error;
        this.sessions.invalidate(session);
        session = await this.sessions.get();
        try {
          return await this.send(serviceName, session, request);
        } catch (second) {
          if (second instanceof SessionExpiredError) {
            throw new ToolError(
              "ERP_UNAVAILABLE",
              "The ERP session could not be established.",
              "expired twice",
            );
          }
          throw second;
        }
      }
    });
  }

  private async send(
    serviceName: string,
    session: string,
    request: Record<string, unknown>,
  ): Promise<SankhyaRecord[]> {
    const url = new URL(this.config.sankhya.addonPath, this.config.sankhya.baseUrl);
    url.searchParams.set("serviceName", serviceName);
    url.searchParams.set("outputType", "json");
    url.searchParams.set("mgeSession", session);

    const payload = await postJson({
      url,
      headers: { "x-api-key": this.config.secrets.apiKey },
      body: { requestBody: { request } },
      dispatcher: this.dispatcher,
      timeoutMs: this.config.sankhya.timeoutMs,
    });
    return extractRecords(payload);
  }
}
