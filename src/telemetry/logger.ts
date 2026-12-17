import { pino, type Logger } from "pino";

export const REDACT_PATHS = [
  "authorization",
  "headers.authorization",
  'headers["x-api-key"]',
  "apiKey",
  "password",
  "mgeSession",
  "jsessionid",
  "*.authorization",
  "*.apiKey",
  "*.password",
  "*.mgeSession",
  "*.jsessionid",
  "*.document",
  "*.cpf",
  "*.email",
  "*.phone",
];

/** Logs always go to stderr: with the stdio transport, stdout is the protocol channel. */
export function createLogger(level: string): Logger {
  return pino(
    {
      level,
      redact: { paths: REDACT_PATHS, censor: "[redacted]" },
      base: { service: "mcp-sankhya" },
    },
    pino.destination(2),
  );
}
