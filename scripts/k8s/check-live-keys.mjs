// Checks that the hand-made Secrets of a Helm release hold the keys the processes need. It reads KEY NAMES
// from stdin (one per line), never values, so the deploy workflow can pipe in `kubectl get secret -o
// go-template` output that lists only `.data` keys.
//   kubectl -n mcp-sankhya get secret mcp-secrets -o go-template='{{range $k,$v := .data}}{{$k}}{{"\n"}}{{end}}' \
//     | node scripts/k8s/check-live-keys.mjs mcp
import { readFileSync } from "node:fs";
import { SECRETS } from "./secret-keys.mjs";

// With the chart the release owns the database logins, so DATABASE_URL is not expected (and not allowed).
export function checkLiveKeys(target, names) {
  const spec = SECRETS[target];
  if (!spec || target === "migrate") throw new Error("target must be mcp or admin");
  const have = new Set(names.map((n) => n.trim()).filter(Boolean));
  // Key names only. Anything else (a KEY=value line, say) is refused WITHOUT echoing it, so a mistaken
  // pipe of values can never end up in a CI log.
  for (const n of have) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(n)) throw new Error("input is not a list of key names");
  }
  const required = spec.required.filter((k) => k !== "DATABASE_URL");
  const allowed = new Set([...required, ...spec.optional]);
  const problems = [];
  for (const k of required) if (!have.has(k)) problems.push(`${spec.secret}: missing key ${k}`);
  for (const k of have) {
    if (k === "DATABASE_URL")
      problems.push(`${spec.secret}: DATABASE_URL must not be here, the release generates it`);
    else if (!allowed.has(k)) problems.push(`${spec.secret}: unexpected key ${k}`);
  }
  if (target === "admin" && !have.has("ADMIN_OIDS") && !have.has("ADMIN_GROUP_IDS")) {
    problems.push("admin-secrets: ADMIN_OIDS or ADMIN_GROUP_IDS is required");
  }
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return [...have].sort();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const target = process.argv[2];
    if (!target) throw new Error("usage: check-live-keys.mjs <mcp|admin> < key-names");
    const keys = checkLiveKeys(target, readFileSync(0, "utf8").split(/\r?\n/));
    console.log(`ok: ${SECRETS[target].secret} holds ${keys.length} keys: ${keys.join(", ")}`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
