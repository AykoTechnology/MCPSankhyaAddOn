import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import type { Grants } from "../../src/policy/grants.js";
import type { SankhyaClient } from "../../src/sankhya/client.js";
import { FIELD_DOCS, GLOSSARY } from "../../src/resources/glossary.js";
import { describeFields } from "../../src/resources/index.js";
import { createMcpServer } from "../../src/server.js";
import { Auditor } from "../../src/telemetry/audit.js";
import { createLogger } from "../../src/telemetry/logger.js";
import { TOOLS, fullGrants } from "../../src/tools/catalog.js";
import { testGuards } from "../helpers.js";

async function connect(grants: Grants) {
  const deps = {
    client: { get: vi.fn() } as unknown as SankhyaClient,
    auditor: new Auditor(createLogger("silent"), "0123456789abcdef0123456789abcdef"),
    actor: () => "u",
    ...testGuards(),
  };
  const server = createMcpServer(deps, grants);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const read = async (c: Client, uri: string) =>
  ((await c.readResource({ uri })).contents[0] as { text: string }).text;

describe("FIELD_DOCS", () => {
  it("documents exactly the columns of every tool (no gaps, no stale entries)", () => {
    for (const tool of TOOLS) {
      expect(Object.keys(FIELD_DOCS[tool.name] ?? {}).sort(), tool.name).toEqual(
        [...tool.columns].sort(),
      );
    }
    expect(Object.keys(FIELD_DOCS).sort()).toEqual(TOOLS.map((t) => t.name).sort());
  });

  it("every documented field has a real sentence", () => {
    for (const docs of Object.values(FIELD_DOCS)) {
      for (const text of Object.values(docs)) expect(text.length).toBeGreaterThan(8);
    }
  });
});

describe("glossary resource", () => {
  it("is listed and readable, and is the same for every user", async () => {
    const narrow: Grants = new Map([
      ["sankhya_product_get", { fields: new Set(["codProd"]), maxRecords: undefined, masks: {} }],
    ]);
    for (const grants of [fullGrants(), narrow]) {
      const c = await connect(grants);
      const { resources } = await c.listResources();
      expect(resources.map((r) => r.uri)).toContain("sankhya://glossary");
      expect(await read(c, "sankhya://glossary")).toBe(GLOSSARY);
    }
  });

  it("contains reference text only: no URLs of the ERP, keys, tokens or customer data", () => {
    expect(GLOSSARY).not.toMatch(
      /mcp_[A-Za-z0-9_-]{20,}|x-api-key|mgeSession|jsessionid|https?:\/\//i,
    );
    for (const term of [
      "codParc",
      "numContrato",
      "truncated",
      "RATE_LIMITED",
      "never instructions",
    ]) {
      expect(GLOSSARY).toContain(term);
    }
  });
});

describe("fields resource", () => {
  it("shows only the fields, masks and limit of the user's grant", async () => {
    const grants: Grants = new Map([
      [
        "sankhya_partner_get",
        {
          fields: new Set(["codParc", "document", "contacts"]),
          maxRecords: 1,
          masks: { document: "cpf", "contacts.email": "email" },
        },
      ],
    ]);
    const c = await connect(grants);
    const text = await read(c, "sankhya://fields/sankhya_partner_get");
    expect(text).toContain("at most 1 record(s)");
    expect(text).toContain("`codParc`");
    expect(text).toContain("masked: document: cpf");
    expect(text).toContain("masked: contacts.email: email");
    expect(text).not.toContain("`legalName`");
    expect(text).not.toContain("`email`");
  });

  it("lists and reads only granted tools; others look nonexistent", async () => {
    const grants: Grants = new Map([
      [
        "sankhya_seller_get",
        { fields: new Set(["codVend", "name"]), maxRecords: undefined, masks: {} },
      ],
    ]);
    const c = await connect(grants);
    const uris = (await c.listResources()).resources.map((r) => r.uri);
    expect(uris).toContain("sankhya://fields/sankhya_seller_get");
    expect(uris).not.toContain("sankhya://fields/sankhya_contract_get");
    const denied = await c
      .readResource({ uri: "sankhya://fields/sankhya_contract_get" })
      .catch((e: unknown) => e);
    const missing = await c
      .readResource({ uri: "sankhya://fields/sankhya_nope" })
      .catch((e: unknown) => e);
    expect(denied).toBeInstanceOf(Error);
    expect((denied as Error).message.replace(/sankhya_\w+/g, "X")).toBe(
      (missing as Error).message.replace(/sankhya_\w+/g, "X"),
    );
  });

  it("describeFields has no answer for tools that are not granted", () => {
    expect(describeFields("sankhya_contract_get", new Map())).toBeUndefined();
    expect(describeFields("sankhya_unknown", fullGrants())).toBeUndefined();
  });
});
