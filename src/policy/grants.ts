/**
 * redact: remove the value. last4: keep the last four characters. email: m***@domain.
 * cpf: mask only 11-digit values (individuals); CNPJ of companies is left as is.
 */
export type MaskKind = "redact" | "last4" | "email" | "cpf";

export const MASK_KINDS: readonly MaskKind[] = ["redact", "last4", "email", "cpf"];

export interface Grant {
  fields: ReadonlySet<string>;
  /** Strictest (smallest) limit among the profiles that grant the tool. */
  maxRecords: number | undefined;
  masks: Readonly<Record<string, MaskKind>>;
}

export type Grants = ReadonlyMap<string, Grant>;

export interface ProfileToolRow {
  tool_name: string;
  fields: unknown;
  masks: unknown;
  max_records: number | null;
}

export const MASK_ORDER: Record<MaskKind, number> = { cpf: 1, email: 1, last4: 2, redact: 3 };

/**
 * Deny by default. Several profiles combine as: union of tools and fields; for the same field the
 * strictest mask wins; the smallest record limit wins. `catalog` maps tool -> real columns, so a
 * profile can never grant a field the tool does not declare (nor anything on the blocklist).
 */
export function mergeGrants(
  rows: readonly ProfileToolRow[],
  catalog: ReadonlyMap<string, readonly string[]>,
): Grants {
  const out = new Map<
    string,
    { fields: Set<string>; max: number | undefined; masks: Record<string, MaskKind> }
  >();
  for (const row of rows) {
    const columns = catalog.get(row.tool_name);
    if (!columns || !Array.isArray(row.fields)) continue;
    const entry = out.get(row.tool_name) ?? {
      fields: new Set<string>(),
      max: undefined,
      masks: {},
    };
    const wanted = new Set(row.fields.filter((f): f is string => typeof f === "string"));
    for (const column of columns) if (wanted.has(column)) entry.fields.add(column);
    if (row.max_records !== null) {
      entry.max = entry.max === undefined ? row.max_records : Math.min(entry.max, row.max_records);
    }
    const masks = (row.masks ?? {}) as Record<string, unknown>;
    for (const [field, kind] of Object.entries(masks)) {
      if (typeof kind !== "string" || !MASK_KINDS.includes(kind as MaskKind)) continue;
      const mask = kind as MaskKind;
      const current = entry.masks[field];
      if (!current || MASK_ORDER[mask] > MASK_ORDER[current]) entry.masks[field] = mask;
    }
    out.set(row.tool_name, entry);
  }
  const grants = new Map<string, Grant>();
  for (const [tool, e] of out) {
    if (e.fields.size === 0) continue;
    grants.set(tool, { fields: e.fields, maxRecords: e.max, masks: e.masks });
  }
  return grants;
}

export function applyMask(kind: MaskKind, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (kind === "redact") return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (kind === "email") {
    const at = text.indexOf("@");
    return at < 1 ? "***" : `${text.slice(0, 1)}***${text.slice(at)}`;
  }
  if (kind === "cpf") {
    const digits = text.replace(/\D/g, "");
    return digits.length === 11 ? `***.***.***-${digits.slice(-2)}` : value;
  }
  return text.length <= 4 ? "****" : `${"*".repeat(text.length - 4)}${text.slice(-4)}`;
}
