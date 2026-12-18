import { createHash } from "node:crypto";
import type { MaskKind } from "./grants.js";

/** One tool inside a profile, as the management UI and the CLI save it. */
export interface ProfileToolSpec {
  tool: string;
  fields: string[];
  maxRecords?: number;
  masks?: Record<string, MaskKind>;
}

export interface ProfileSnapshot {
  description: string;
  tools: ProfileToolSpec[];
}

/** Canonical form: same content, same shape, so hashes and diffs do not depend on input order. */
export function normalizeTools(tools: readonly ProfileToolSpec[]): ProfileToolSpec[] {
  return [...tools]
    .sort((a, b) => a.tool.localeCompare(b.tool))
    .map((t) => ({
      tool: t.tool,
      fields: [...new Set(t.fields)].sort(),
      ...(t.maxRecords !== undefined ? { maxRecords: t.maxRecords } : {}),
      masks: Object.fromEntries(
        Object.entries(t.masks ?? {}).sort(([a], [b]) => a.localeCompare(b)),
      ),
    }));
}

export function snapshotOf(
  description: string,
  tools: readonly ProfileToolSpec[],
): ProfileSnapshot {
  return { description, tools: normalizeTools(tools) };
}

/** Identity of a profile's content; "" for one that does not exist. */
export function profileHash(snapshot: ProfileSnapshot | undefined): string {
  if (!snapshot) return "";
  return createHash("sha256")
    .update(JSON.stringify(snapshotOf(snapshot.description, snapshot.tools)))
    .digest("hex");
}

const quote = (s: string): string => (s.length > 60 ? `"${s.slice(0, 57)}..."` : `"${s}"`);

/** Human-readable before/after, one line per change. Pure: it never sees data, only policy. */
export function diffProfiles(
  before: ProfileSnapshot | undefined,
  after: ProfileSnapshot | undefined,
): string[] {
  const lines: string[] = [];
  if (!before && !after) return lines;
  if (!before && after) lines.push("profile created");
  if (before && !after) lines.push("profile deleted");
  if (before && after && before.description !== after.description) {
    lines.push(`description: ${quote(before.description)} -> ${quote(after.description)}`);
  }
  const b = new Map((before?.tools ?? []).map((t) => [t.tool, t]));
  const a = new Map((after?.tools ?? []).map((t) => [t.tool, t]));
  for (const name of [...new Set([...b.keys(), ...a.keys()])].sort()) {
    const x = b.get(name);
    const y = a.get(name);
    if (!x && y) {
      lines.push(`+ ${name}: ${y.fields.join(", ")}`);
      if (y.maxRecords !== undefined) lines.push(`  limit ${name}: ${String(y.maxRecords)}`);
      for (const [f, m] of Object.entries(y.masks ?? {})) lines.push(`  mask ${name}.${f}: ${m}`);
      continue;
    }
    if (x && !y) {
      lines.push(`- ${name}: ${x.fields.join(", ")}`);
      continue;
    }
    if (!x || !y) continue;
    const added = y.fields.filter((f) => !x.fields.includes(f));
    const removed = x.fields.filter((f) => !y.fields.includes(f));
    if (added.length > 0) lines.push(`+ ${name}: ${added.join(", ")}`);
    if (removed.length > 0) lines.push(`- ${name}: ${removed.join(", ")}`);
    const masks = new Set([...Object.keys(x.masks ?? {}), ...Object.keys(y.masks ?? {})]);
    for (const key of [...masks].sort()) {
      const from = x.masks?.[key] ?? "none";
      const to = y.masks?.[key] ?? "none";
      if (from !== to) lines.push(`mask ${name}.${key}: ${from} -> ${to}`);
    }
    if (x.maxRecords !== y.maxRecords) {
      lines.push(
        `limit ${name}: ${String(x.maxRecords ?? "tool default")} -> ${String(y.maxRecords ?? "tool default")}`,
      );
    }
  }
  return lines;
}
