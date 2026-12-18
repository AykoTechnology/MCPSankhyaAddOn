import { MASK_ORDER, type MaskKind } from "./grants.js";
import type { ProfileToolSpec } from "./profile.js";

export type Sensitivity = "personal" | "financial";

/**
 * Fields that carry personal or financial data. Releasing one needs a second administrator
 * (ADR-0008); the editor also tags them. A test keeps this aligned with the tool catalog.
 */
export const SENSITIVE: Readonly<Record<string, Readonly<Record<string, Sensitivity>>>> = {
  sankhya_partner_get: {
    document: "personal",
    email: "personal",
    phone: "personal",
    contacts: "personal",
  },
  sankhya_contact_get: { name: "personal", email: "personal" },
  sankhya_seller_get: { email: "personal" },
  sankhya_contract_get: { items: "financial", prices: "financial" },
  sankhya_opportunity_get: { value: "financial", items: "financial" },
};

const strength = (m: MaskKind | undefined): number => (m ? MASK_ORDER[m] : 0);

/**
 * Why a profile change needs a second administrator. Empty means it can be applied at once.
 * A change needs approval only when it RELEASES more sensitive data than the profile does today:
 * a new sensitive field, a weaker mask on one, or a higher record limit on a tool that carries one.
 * Removing access or touching non-sensitive fields never does.
 * `caps` is each tool's own record cap, the effective limit when the profile sets none.
 */
export function approvalReasons(
  before: readonly ProfileToolSpec[] | undefined,
  after: readonly ProfileToolSpec[],
  caps: ReadonlyMap<string, number>,
): string[] {
  const reasons: string[] = [];
  const old = new Map((before ?? []).map((t) => [t.tool, t]));
  for (const t of after) {
    const flags = SENSITIVE[t.tool] ?? {};
    const sensitive = t.fields.filter((f) => f in flags);
    if (sensitive.length === 0) continue;
    const prev = old.get(t.tool);
    for (const f of sensitive) {
      const kind = flags[f] as Sensitivity;
      if (!prev?.fields.includes(f)) {
        reasons.push(`grants ${t.tool}.${f} (${kind})`);
        continue;
      }
      const masks = [f, ...Object.keys(prev.masks ?? {}).filter((k) => k.startsWith(`${f}.`))];
      for (const key of masks) {
        if (strength(t.masks?.[key]) < strength(prev.masks?.[key])) {
          reasons.push(`weakens the mask on ${t.tool}.${key}`);
        }
      }
    }
    if (prev) {
      const cap = caps.get(t.tool) ?? Number.POSITIVE_INFINITY;
      if ((t.maxRecords ?? cap) > (prev.maxRecords ?? cap)) {
        reasons.push(`raises the record limit on ${t.tool}`);
      }
    }
  }
  return reasons;
}
