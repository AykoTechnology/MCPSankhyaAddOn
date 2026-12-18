import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Grants } from "../policy/grants.js";
import { TOOLS } from "../tools/catalog.js";
import { FIELD_DOCS, GLOSSARY } from "./glossary.js";

export const GLOSSARY_URI = "sankhya://glossary";
const FIELDS_PREFIX = "sankhya://fields/";

/** What one tool returns for THIS user: only granted fields, with their masks and limits. */
export function describeFields(tool: string, grants: Grants): string | undefined {
  const grant = grants.get(tool);
  const entry = TOOLS.find((t) => t.name === tool);
  if (!grant || !entry) return undefined; // same answer for "unknown" and "not yours"
  const docs = FIELD_DOCS[tool] ?? {};
  const rows = entry.columns
    .filter((c) => grant.fields.has(c))
    .map((c) => {
      const masks = Object.entries(grant.masks)
        .filter(([f]) => f === c || f.startsWith(`${c}.`))
        .map(([f, kind]) => `${f}: ${kind}`);
      const note = masks.length > 0 ? ` _(masked: ${masks.join(", ")})_` : "";
      return `| \`${c}\` | ${docs[c] ?? ""}${note} |`;
    });
  const limit = Math.min(entry.maxRecords, grant.maxRecords ?? entry.maxRecords);
  return [
    `# ${tool}`,
    "",
    `Returns at most ${String(limit)} record(s) per call.`,
    "",
    "| Field | Meaning |",
    "|---|---|",
    ...rows,
    "",
  ].join("\n");
}

/** Reference resources. They hold no customer data and never reveal tools the user was not granted. */
export function registerResources(server: McpServer, grants: Grants): void {
  server.registerResource(
    "glossary",
    GLOSSARY_URI,
    {
      title: "Sankhya glossary",
      description: "Entities, keys, result conventions and usage guidance for the sankhya_* tools.",
      mimeType: "text/markdown",
    },
    (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: GLOSSARY }] }),
  );

  server.registerResource(
    "tool-fields",
    new ResourceTemplate(`${FIELDS_PREFIX}{tool}`, {
      list: () => ({
        resources: [...grants.keys()].map((tool) => ({
          uri: `${FIELDS_PREFIX}${tool}`,
          name: `${tool} fields`,
          mimeType: "text/markdown",
        })),
      }),
    }),
    {
      title: "Tool fields",
      description: "Meaning of each field a tool returns to you, with masks and record limit.",
      mimeType: "text/markdown",
    },
    (uri, variables) => {
      const tool = String(variables["tool"] ?? "");
      const text = describeFields(tool, grants);
      if (text === undefined) throw new Error(`Resource not found: ${uri.href}`);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
    },
  );
}
