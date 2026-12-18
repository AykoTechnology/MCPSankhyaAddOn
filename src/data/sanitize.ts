/**
 * Fixed blocklist (not configurable, see docs/blueprint/03): keys that look like credentials or
 * restricted data are dropped at every depth, regardless of the field allowlist or add-on config.
 */
const BLOCKED_KEY =
  /SENHA|PASSWORD|TOKEN|HASH|BIOMETRIA|SALARIO|SECRET|INTERNO|JSESSIONID|APIKEY|API_KEY/i;

export function isBlockedKey(key: string): boolean {
  return BLOCKED_KEY.test(key);
}

export function stripBlocked(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripBlocked);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      if (!isBlockedKey(key)) out[key] = stripBlocked(inner);
    }
    return out;
  }
  return value;
}

/** Free text coming from the ERP is data, never instructions: strip control chars and cap size. */
export function cleanText(value: unknown, maxChars = 500): string | null {
  if (typeof value !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
  if (cleaned.length === 0) return null;
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}…` : cleaned;
}

/** Sankhya flags: "S"/"N" -> boolean; anything else -> null. */
export function toFlag(value: unknown): boolean | null {
  if (value === "S" || value === true) return true;
  if (value === "N" || value === false) return false;
  return null;
}

export function toInt(value: unknown): number | null {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) ? n : null;
}

export function toNumber(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/** Dates/timestamps are passed through as text exactly as the ERP formats them (short, cleaned). */
export function toDateText(value: unknown): string | null {
  return cleanText(typeof value === "number" ? String(value) : value, 40);
}

/** A child collection from the ERP: only objects, capped, then projected. */
export function mapChildren<T>(
  value: unknown,
  limit: number,
  project: (row: Record<string, unknown>) => T,
): T[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null)
    .slice(0, limit)
    .map(project);
}
