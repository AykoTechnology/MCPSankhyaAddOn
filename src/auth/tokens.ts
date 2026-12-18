import { createHash, randomBytes } from "node:crypto";

export const TOKEN_PREFIX = "mcp_";
export const MAX_TOKEN_DAYS = 90;
export const DEFAULT_TOKEN_DAYS = 30;

/** 256 bits of entropy; the prefix makes leaked tokens detectable by secret scanners. */
export function generateToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString("base64url");
}

/** Only the SHA-256 is stored: a database leak does not leak usable tokens. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function looksLikeToken(value: string): boolean {
  return /^mcp_[A-Za-z0-9_-]{43,}$/.test(value);
}

/** First characters only, to recognise a token in the UI/CLI without revealing it. */
export function tokenPrefix(token: string): string {
  return token.slice(0, TOKEN_PREFIX.length + 4);
}
