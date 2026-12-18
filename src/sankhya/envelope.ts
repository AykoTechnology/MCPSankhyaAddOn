import { SessionExpiredError, ToolError } from "./errors.js";

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// Heuristics for "session no longer valid". To be confirmed against Dev (see docs/blueprint/08).
const SESSION_HINT = /sess[aã]o|session|n[aã]o autenticad|not authenticated|login/i;

/** Sankhya often sends `statusMessage` base64-encoded; decode it when the result is readable text. */
export function decodeStatusMessage(value: string): string {
  if (value.length < 8 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return value;
  }
  const decoded = Buffer.from(value, "base64").toString("utf8");
  // Readable only: no replacement characters and no control characters other than whitespace.
  // eslint-disable-next-line no-control-regex
  return decoded.includes("\uFFFD") || /[\u0000-\u0008\u000E-\u001F]/.test(decoded)
    ? value
    : decoded;
}

function statusMessage(payload: Json): string {
  const m = payload["statusMessage"] ?? payload["mensagem"];
  return typeof m === "string" ? decodeStatusMessage(m) : "";
}

/** Throws when the broker/add-on envelope is not a technical success. */
export function assertBrokerSuccess(httpStatus: number, payload: unknown): Json {
  if (httpStatus === 401) throw new SessionExpiredError();
  if (httpStatus === 403) {
    throw new ToolError("ERP_REJECTED", "The ERP refused the request.", `http ${httpStatus}`);
  }
  if (httpStatus >= 500) {
    throw new ToolError(
      "ERP_UNAVAILABLE",
      "The ERP is temporarily unavailable.",
      `http ${httpStatus}`,
    );
  }
  if (!isObject(payload)) {
    throw new ToolError(
      "ERP_UNAVAILABLE",
      "The ERP returned an unreadable response.",
      "non-object body",
    );
  }

  // Add-on error shape: { codigo, mensagem }
  const code = payload["codigo"];
  if (typeof code === "string") {
    if (code === "NAO_AUTORIZADO") throw new SessionExpiredError();
    throw new ToolError(
      "ERP_REJECTED",
      "The ERP rejected the query.",
      `${code}: ${statusMessage(payload)}`,
    );
  }

  // Broker shape: { status: "1" | "0" | ..., statusMessage }
  const rawStatus = payload["status"];
  const status =
    typeof rawStatus === "string" || typeof rawStatus === "number" ? String(rawStatus) : undefined;
  if (rawStatus !== undefined && status !== "1") {
    const message = statusMessage(payload);
    if (SESSION_HINT.test(message))
      throw new SessionExpiredError(`status ${status ?? "unknown"}: ${message}`);
    throw new ToolError(
      "ERP_REJECTED",
      "The ERP rejected the query.",
      `status ${status ?? "unknown"}: ${message}`,
    );
  }
  return payload;
}

/** `responseBody.body` of a Get service: always a list of dynamic records. */
export function extractRecords(payload: Json): Json[] {
  const responseBody = payload["responseBody"];
  const body = isObject(responseBody) ? responseBody["body"] : undefined;
  if (!Array.isArray(body)) {
    throw new ToolError(
      "ERP_REJECTED",
      "The ERP returned an unexpected shape.",
      "body is not a list",
    );
  }
  return body.filter(isObject);
}

/** `responseBody.jsessionid.$` of MobileLoginSP.login. */
export function extractSessionId(payload: Json): string {
  const responseBody = payload["responseBody"];
  const jsession = isObject(responseBody) ? responseBody["jsessionid"] : undefined;
  const value = isObject(jsession) ? jsession["$"] : undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new ToolError("ERP_UNAVAILABLE", "Could not establish an ERP session.", "no jsessionid");
  }
  return value;
}
