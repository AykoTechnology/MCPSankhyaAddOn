import { observeErpRequest, withSpan } from "../telemetry/instruments.js";
import {
  BrokenCircuitError,
  CircuitState,
  ConsecutiveBreaker,
  ExponentialBackoff,
  bulkhead,
  circuitBreaker,
  handleWhen,
  retry,
  wrap,
} from "cockatiel";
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
  private readonly breaker;

  constructor(
    private readonly config: AppConfig,
    private readonly sessions: SessionManager,
    private readonly dispatcher: Dispatcher,
  ) {
    const transientRetry = retry(handleWhen(isTransient), {
      maxAttempts: 1,
      backoff: new ExponentialBackoff({ initialDelay: 200, maxDelay: 600 }),
    });
    // Only infrastructure failures open the breaker; a business rejection (400/422) never does.
    // Open = fail fast with ERP_UNAVAILABLE instead of piling requests on a struggling ERP.
    const breaker = circuitBreaker(handleWhen(isTransient), {
      halfOpenAfter: config.sankhya.breakerResetMs,
      breaker: new ConsecutiveBreaker(config.sankhya.breakerFailures),
    });
    this.breaker = breaker;
    this.policy = wrap(bulkhead(config.sankhya.maxConcurrency, 16), breaker, transientRetry);
  }

  /** "closed" | "open" | "half-open": for readiness and metrics. */
  get circuitState(): "closed" | "open" | "half-open" | "isolated" {
    switch (this.breaker.state) {
      case CircuitState.Closed:
        return "closed";
      case CircuitState.Open:
        return "open";
      case CircuitState.HalfOpen:
        return "half-open";
      default:
        return "isolated";
    }
  }

  /** Runs one Get and returns its records. Re-logins at most once when the session expired. */
  get(service: ServiceKey, request: Record<string, unknown>): Promise<SankhyaRecord[]> {
    const serviceName = resolveService(service);
    const started = Date.now();
    return withSpan("sankhya.get", { "sankhya.service": serviceName }, async () => {
      try {
        const rows = await this.run(serviceName, request);
        observeErpRequest(serviceName, "ok", Date.now() - started);
        return rows;
      } catch (error) {
        observeErpRequest(serviceName, "error", Date.now() - started);
        throw error;
      }
    });
  }

  private async run(
    serviceName: string,
    request: Record<string, unknown>,
  ): Promise<SankhyaRecord[]> {
    try {
      return await this.guarded(serviceName, request);
    } catch (error) {
      if (error instanceof BrokenCircuitError) {
        throw new ToolError(
          "ERP_UNAVAILABLE",
          "The ERP is temporarily unavailable. Try again in a few seconds.",
          "circuit open",
        );
      }
      throw error;
    }
  }

  private guarded(serviceName: string, request: Record<string, unknown>): Promise<SankhyaRecord[]> {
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
