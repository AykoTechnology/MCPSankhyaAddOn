import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import type { Grants } from "../../src/policy/grants.js";
import type { SankhyaClient } from "../../src/sankhya/client.js";
import { createMcpServer } from "../../src/server.js";
import { testGuards } from "../helpers.js";
import { Auditor } from "../../src/telemetry/audit.js";
import { createLogger } from "../../src/telemetry/logger.js";
import { TOOLS, fullGrants } from "../../src/tools/catalog.js";

/** Rows below are SYNTHETIC (shaped after the add-on docs), not real Quality data. */
async function connect(rows: Record<string, unknown>[], grants: Grants = fullGrants()) {
  const get = vi.fn(() => Promise.resolve(rows));
  const deps = {
    client: { get } as unknown as SankhyaClient,
    auditor: new Auditor(createLogger("silent"), "0123456789abcdef0123456789abcdef"),
    actor: () => "test",
    ...testGuards(),
  };
  const server = createMcpServer(deps, grants);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args });
  return { client, get, call };
}

const items = (r: unknown) =>
  (r as { structuredContent: { items: Record<string, unknown>[] } }).structuredContent.items;
const text = (r: unknown) =>
  ((r as { content: { text: string }[] }).content[0] as { text: string }).text;

const PARTNER = {
  CODPARC: 1585,
  NOMEPARC: "Cliente Exemplo",
  RAZAOSOCIAL: "Cliente Exemplo Ltda",
  TIPPESSOA: "J",
  CGC_CPF: "12345678000190",
  ATIVO: "S",
  EMAIL: "financeiro@exemplo.com",
  TELEFONE: "27  999990001",
  CODVEND: 12,
  SENHA: "must-never-leak",
  contacts: Array.from({ length: 12 }, (_, i) => ({
    CODCONTATO: i + 1,
    NOMECONTATO: `Contato ${String(i + 1)}`,
    CARGO: "Compras",
    EMAIL: `contato${String(i + 1)}@exemplo.com`,
    TELEFONE: "27  988880000",
    TOKEN: "x",
  })),
};

describe("catalog", () => {
  it("has the eight Wave-1 read-only tools, all annotated read-only", async () => {
    const { client } = await connect([]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "sankhya_business_group_get",
        "sankhya_contact_get",
        "sankhya_contract_get",
        "sankhya_opportunity_get",
        "sankhya_partner_get",
        "sankhya_product_get",
        "sankhya_seller_get",
        "sankhya_service_get",
      ].sort(),
    );
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.annotations?.destructiveHint).toBe(false);
      expect((t.description ?? "").length).toBeLessThanOrEqual(400);
    }
    expect(TOOLS).toHaveLength(8);
  });

  it("every tool requires a filter and does no I/O without one", async () => {
    const { client, get, call } = await connect([]);
    for (const t of (await client.listTools()).tools) {
      if (t.name === "sankhya_contract_get") continue; // numContrato is a required schema field
      const res = await call(t.name, {});
      expect(res.isError, t.name).toBe(true);
      expect(text(res)).toMatch(/^INVALID_INPUT/);
    }
    expect(get).not.toHaveBeenCalled();
  });
});

describe("sankhya_partner_get", () => {
  it("normalises the document to digits and projects safe fields", async () => {
    const { get, call } = await connect([PARTNER]);
    const res = await call("sankhya_partner_get", { document: "12.345.678/0001-90" });
    expect(get).toHaveBeenCalledWith("partner", { document: "12345678000190" });
    const [p] = items(res);
    expect(p).toMatchObject({
      codParc: 1585,
      name: "Cliente Exemplo",
      active: true,
      contacts: null,
    });
    expect(JSON.stringify(res)).not.toContain("must-never-leak");
  });

  it("rejects malformed documents and double filters before any I/O", async () => {
    const { get, call } = await connect([PARTNER]);
    expect((await call("sankhya_partner_get", { document: "123" })).isError).toBe(true);
    expect(
      (await call("sankhya_partner_get", { codParc: 1, document: "12345678901" })).isError,
    ).toBe(true);
    expect(get).not.toHaveBeenCalled();
  });

  it("returns at most 10 contacts, only when asked, without credentials", async () => {
    const { call } = await connect([PARTNER]);
    const res = await call("sankhya_partner_get", { codParc: 1585, includeContacts: true });
    const [p] = items(res);
    expect((p?.["contacts"] as unknown[]).length).toBe(10);
    expect(JSON.stringify(res)).not.toContain('"TOKEN"');
  });

  it("applies child masks keyed <field>.<column> from the profile", async () => {
    const grants: Grants = new Map([
      [
        "sankhya_partner_get",
        {
          fields: new Set(["codParc", "document", "contacts"]),
          maxRecords: undefined,
          masks: { document: "cpf", "contacts.email": "email" },
        },
      ],
    ]);
    const { call } = await connect(
      [{ ...PARTNER, CGC_CPF: "12345678901", contacts: [PARTNER.contacts[0]] }],
      grants,
    );
    const res = await call("sankhya_partner_get", { codParc: 1585, includeContacts: true });
    const [p] = items(res);
    expect(p?.["document"]).toBe("***.***.***-01");
    expect((p?.["contacts"] as Record<string, string>[])[0]).toMatchObject({
      email: "c***@exemplo.com",
    });
    expect(p).not.toHaveProperty("name");
  });

  it("does not mask a CNPJ with the cpf mask", async () => {
    const grants: Grants = new Map([
      [
        "sankhya_partner_get",
        { fields: new Set(["document"]), maxRecords: undefined, masks: { document: "cpf" } },
      ],
    ]);
    const { call } = await connect([PARTNER], grants);
    expect(items(await call("sankhya_partner_get", { codParc: 1585 }))[0]?.["document"]).toBe(
      "12345678000190",
    );
  });
});

describe("sankhya_contact_get", () => {
  it("accepts codParc alone and codParc + codContato, but not a mix with other filters", async () => {
    const { get, call } = await connect([PARTNER.contacts[0] as Record<string, unknown>]);
    expect((await call("sankhya_contact_get", { codParc: 1585 })).isError).toBeFalsy();
    expect(
      (await call("sankhya_contact_get", { codParc: 1585, codContato: 1 })).isError,
    ).toBeFalsy();
    expect(get).toHaveBeenNthCalledWith(1, "contact", { codParc: 1585 });
    expect(get).toHaveBeenNthCalledWith(2, "contact", { codParc: 1585, codContato: 1 });
    expect(get).toHaveBeenCalledTimes(2);
    const before = get.mock.calls.length;
    for (const args of [
      { codContato: 1 },
      { codParc: 1, email: "a@b.co" },
      { email: "a@b.co", phone: "27  999990001" },
      { document: "12345678901", codParc: 1 },
    ]) {
      expect((await call("sankhya_contact_get", args)).isError, JSON.stringify(args)).toBe(true);
    }
    expect(get.mock.calls.length).toBe(before);
  });

  it("maps phone to telefoneNumero", async () => {
    const { get, call } = await connect([]);
    await call("sankhya_contact_get", { phone: "27  999990001" });
    expect(get).toHaveBeenCalledWith("contact", { telefoneNumero: "27  999990001" });
  });
});

describe("sankhya_service_get / business_group / seller", () => {
  it("maps the service supplier reference to the add-on's reference field", async () => {
    const { get, call } = await connect([
      { CODPROD: 7, DESCRPROD: "Hosting", REFFORN: "SUP-9", ATIVO: "S" },
    ]);
    const res = await call("sankhya_service_get", { supplierReference: "SUP-9" });
    expect(get).toHaveBeenCalledWith("service", { reference: "SUP-9" });
    expect(items(res)[0]).toEqual({
      codProd: 7,
      description: "Hosting",
      supplierReference: "SUP-9",
      active: true,
    });
  });

  it("business group name needs at least 3 characters", async () => {
    const { get, call } = await connect([
      { CODGRUPOEMPRESARIAL: 419, NOMEGRUPOEMPRESARIAL: "GRUPO X" },
    ]);
    expect((await call("sankhya_business_group_get", { name: "ab" })).isError).toBe(true);
    expect(get).not.toHaveBeenCalled();
    const ok = await call("sankhya_business_group_get", { name: "GRUPO" });
    expect(items(ok)[0]).toEqual({ codGrupoEmpresarial: 419, name: "GRUPO X" });
  });

  it("seller drops credential-like columns even if the add-on sends them", async () => {
    const { call } = await connect([
      {
        CODVEND: 3,
        APELIDO: "Ana",
        EMAIL: "ana@x.co",
        ATIVO: "S",
        TIPVEND: "V",
        SENHA: "p",
        TOKENAPI: "t",
      },
    ]);
    const res = await call("sankhya_seller_get", { codVend: 3 });
    expect(items(res)[0]).toMatchObject({ codVend: 3, name: "Ana", active: true, type: "V" });
    expect(JSON.stringify(res)).not.toMatch(/SENHA|TOKENAPI|"p"/);
  });
});

describe("sankhya_contract_get", () => {
  const rows = [
    {
      NUMCONTRATO: 1844,
      CODPARC: 1585,
      CODEMP: 1,
      DTCONTRATO: "2026-01-10",
      ATIVO: "S",
      NOMEPARC: "Cliente Exemplo",
      items: Array.from({ length: 60 }, (_, i) => ({ CODPROD: i + 1 })),
      occurrences: Array.from({ length: 30 }, (_, i) => ({
        CODPROD: 1,
        CODOCOR: i + 1,
        DTOCOR: "d",
      })),
      prices: [{ CODPROD: 1, REFERENCIA: "2026-01", VALOR: "99.9" }],
    },
  ];

  it("returns the header only by default", async () => {
    const { call } = await connect(rows);
    const [c] = items(await call("sankhya_contract_get", { numContrato: 1844 }));
    expect(c).toMatchObject({
      numContrato: 1844,
      active: true,
      items: null,
      occurrences: null,
      prices: null,
    });
    expect(c?.["partnerName"]).toBe("Cliente Exemplo");
  });

  it("caps children: 50 items, the 20 most recent occurrences", async () => {
    const { call } = await connect(rows);
    const res = await call("sankhya_contract_get", {
      numContrato: 1844,
      includeItems: true,
      includeOccurrences: true,
      includePrices: true,
    });
    const [c] = items(res);
    expect((c?.["items"] as unknown[]).length).toBe(50);
    const occ = c?.["occurrences"] as { codOcor: number }[];
    expect(occ).toHaveLength(20);
    expect(occ[0]?.codOcor).toBe(11);
    expect((c?.["prices"] as { value: number }[])[0]?.value).toBe(99.9);
  });

  it("prices never appear without the prices grant, even when requested", async () => {
    const grants: Grants = new Map([
      [
        "sankhya_contract_get",
        { fields: new Set(["numContrato", "items"]), maxRecords: undefined, masks: {} },
      ],
    ]);
    const { call } = await connect(rows, grants);
    const res = await call("sankhya_contract_get", {
      numContrato: 1844,
      includePrices: true,
      includeItems: true,
    });
    expect(JSON.stringify(res)).not.toContain("99.9");
    expect(items(res)[0]).not.toHaveProperty("prices");
  });
});

describe("sankhya_opportunity_get", () => {
  it("projects header and caps items at 50", async () => {
    const { get, call } = await connect([
      {
        IDOPP: 9,
        SF_OPP_ID: "006XX0000012345",
        OPP_NOME: "Renewal",
        VLR_OPP: "1500.5",
        CODPARC: 1585,
        CONGELADA: "N",
        DATAINICIOCONTRATO: "2026-01-01T00:00:00",
        ORIGEM: "Renewal",
        items: Array.from({ length: 70 }, (_, i) => ({
          IDOPPI: i + 1,
          CODPROD: 3,
          QTD: 2,
          VLR_UNIT: 10,
        })),
      },
    ]);
    const res = await call("sankhya_opportunity_get", { sfOppId: "006XX0000012345" });
    expect(get).toHaveBeenCalledWith("opportunity", { sfOppId: "006XX0000012345" });
    const [o] = items(res);
    expect(o).toMatchObject({
      idOpp: 9,
      value: 1500.5,
      frozen: false,
      contractStart: "2026-01-01T00:00:00",
      origin: "Renewal",
    });
    expect((o?.["items"] as unknown[]).length).toBe(50);
  });
});

describe("sankhya_opportunity_get on an add-on that lacks the optional columns", () => {
  it("returns null for them instead of failing (e.g. Quality)", async () => {
    const { call } = await connect([{ IDOPP: 9, OPP_NOME: "Renewal", CODPARC: 1585 }]);
    const res = await call("sankhya_opportunity_get", { idOpp: 9 });
    expect(items(res)[0]).toMatchObject({
      idOpp: 9,
      contractStart: null,
      contractEnd: null,
      origin: null,
      frozen: null,
      cancelledAt: null,
      type: null,
    });
  });
});

describe("ToolDefinition.sources stays in sync with project()", () => {
  // Probe: records every top-level column read; child collections (named by the dotted sources)
  // return one probing child so their columns are recorded as "<collection>.<COLUMN>".
  it.each(TOOLS.map((t) => [t.name, t] as const))("%s", (_name, tool) => {
    const reads = new Set<string>();
    const collections = new Set(
      tool.sources.filter((s) => s.includes(".")).map((s) => s.split(".")[0]),
    );
    const probe = (prefix: string): Record<string, unknown> =>
      new Proxy<Record<string, unknown>>(
        {},
        {
          get(_t, key) {
            if (typeof key !== "string") return undefined;
            if (!prefix && collections.has(key)) {
              return [probe(`${key}.`)];
            }
            reads.add(`${prefix}${key}`);
            return "x";
          },
        },
      );
    const all = {
      includeContacts: true,
      includeItems: true,
      includeOccurrences: true,
      includePrices: true,
    };
    tool.project(probe(""), all);
    expect([...reads].sort()).toEqual([...tool.sources].sort());
  });
});
