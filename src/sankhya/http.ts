import { Agent, type Dispatcher, request } from "undici";
import { ToolError } from "./errors.js";
import { assertBrokerSuccess } from "./envelope.js";
import type { AppConfig } from "../config/env.js";

export function createDispatcher(config: AppConfig): Agent {
  return new Agent({
    connections: 16,
    keepAliveTimeout: 30_000,
    connect: { timeout: config.sankhya.connectTimeoutMs },
    headersTimeout: config.sankhya.timeoutMs,
    bodyTimeout: config.sankhya.timeoutMs,
  });
}

export interface PostOptions {
  url: URL;
  headers: Record<string, string>;
  body: unknown;
  dispatcher: Dispatcher;
  timeoutMs: number;
}

/** POST JSON, validate the broker envelope, return the parsed payload. Never logs bodies. */
export async function postJson(opts: PostOptions): Promise<Record<string, unknown>> {
  let status: number;
  let text: string;
  try {
    const res = await request(opts.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...opts.headers },
      body: JSON.stringify(opts.body),
      dispatcher: opts.dispatcher,
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    status = res.statusCode;
    text = await res.body.text();
  } catch (cause) {
    throw new ToolError(
      "ERP_UNAVAILABLE",
      "The ERP is temporarily unavailable.",
      cause instanceof Error ? cause.name : "network error",
    );
  }

  let payload: unknown;
  try {
    payload = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    payload = undefined;
  }
  return assertBrokerSuccess(status, payload);
}
