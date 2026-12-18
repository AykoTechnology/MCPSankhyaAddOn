// Writes the digests of the images a release just built and signed into the kustomizations.
//   node scripts/release/set-digests.mjs --mcp sha256:<64 hex> --admin sha256:<64 hex> [--dir deploy/k8s]
// It only edits `digest:` lines of known images; an unknown image, a malformed digest or a missing
// entry aborts without touching any file. Nothing else in the manifests changes.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const IMAGES = {
  mcp: "ghcr.io/aykotechnology/mcpsankhyaaddon/mcp",
  admin: "ghcr.io/aykotechnology/mcpsankhyaaddon/admin",
};
const FILES = { base: ["mcp", "admin"], migrate: ["admin"] };
const DIGEST = /^sha256:[0-9a-f]{64}$/;

function args(argv) {
  const out = { dir: "deploy/k8s" };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.replace(/^--/, "");
    if (!["mcp", "admin", "dir"].includes(key ?? "") || argv[i + 1] === undefined) {
      throw new Error(`unknown or incomplete argument: ${argv[i]}`);
    }
    out[key] = argv[i + 1];
  }
  return out;
}

export function setDigests(argv) {
  const a = args(argv);
  for (const name of ["mcp", "admin"]) {
    if (!DIGEST.test(a[name] ?? "")) throw new Error(`--${name} must be sha256:<64 hex>`);
    if (/^sha256:0{64}$/.test(a[name])) throw new Error(`--${name} is the placeholder digest`);
  }
  const plan = [];
  for (const [folder, names] of Object.entries(FILES)) {
    const path = join(a.dir, folder, "kustomization.yaml");
    let text = readFileSync(path, "utf8");
    for (const name of names) {
      const re = new RegExp(
        `(- name: ${IMAGES[name].replaceAll("/", "\\/")}\\n\\s+digest: )sha256:[0-9a-f]{64}`,
      );
      if (!re.test(text)) throw new Error(`${path}: no digest entry for ${IMAGES[name]}`);
      text = text.replace(re, `$1${a[name]}`);
    }
    plan.push([path, text]);
  }
  for (const [path, text] of plan) writeFileSync(path, text);
  return plan.map(([p]) => p);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    for (const p of setDigests(process.argv.slice(2))) console.log(`updated ${p}`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
