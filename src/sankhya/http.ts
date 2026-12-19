import { Agent, type Dispatcher, request } from "undici";
import { ToolError } from "./errors.js";
import { erpTrustStore, loadExtraCa } from "./trust.js";
import { assertBrokerSuccess } from "./envelope.js";
import type { AppConfig } from "../config/env.js";

export function createDispatcher(config: AppConfig): Agent {
  // An internal CA is trusted for the ERP connection only, on top of the public roots. An unreadable,
  // expired or key-carrying file stops the process: falling back to "no extra CA" would only move the
  // failure to the first call, and nothing here ever turns certificate verification off.
  const ca = config.sankhya.caFile ? erpTrustStore(loadExtraCa(config.sankhya.caFile)) : undefined;
  return new Agent({
    connections: 16,
    keepAliveTimeout: 30_000,
    connect: { timeout: config.sankhya.connectTimeoutMs, ...(ca ? { ca } : {}) },
    headersTimeout: config.sankhya.timeoutMs,
    bodyTimeout: config.sankhya.timeoutMs,
  });
}

/**
 * Sankhya can answer in ISO-8859-1/Windows-1252 (seen on Quality: "descri\uFFFD\uFFFDo").
 * Honour a declared charset; otherwise accept valid UTF-8 and fall back to Windows-1252.
 */
export function decodeBody(bytes: Uint8Array, contentType: string | string[] | undefined): string {
  const header = Array.isArray(contentType) ? contentType.join(";") : (contentType ?? "");
  const declared = /charset=("?)([^";\s]+)\1/i.exec(header)?.[2];
  if (declared && !/^utf-?8$/i.test(declared)) {
    try {
      return new TextDecoder(declared).decode(bytes);
    } catch {
      // Unknown charset label: fall through to detection.
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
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
    text = decodeBody(new Uint8Array(await res.body.arrayBuffer()), res.headers["content-type"]);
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
