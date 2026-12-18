import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import type { SankhyaClient } from "../../src/sankhya/client.js";
import { createMcpServer } from "../../src/server.js";
import { testGuards } from "../helpers.js";
import { fullGrants } from "../../src/tools/catalog.js";
import { Auditor } from "../../src/telemetry/audit.js";
import { createLogger } from "../../src/telemetry/logger.js";

async function connect(rows: Record<string, unknown>[] = []) {
  const get = vi.fn(() => Promise.resolve(rows));
  const deps = {
    client: { get } as unknown as SankhyaClient,
    auditor: new Auditor(createLogger("silent"), "0123456789abcdef0123456789abcdef"),
    actor: () => "test",
    ...testGuards(),
  };
  const server = createMcpServer(deps, fullGrants());
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, get };
}

const text = (r: unknown): string =>
  ((r as { content: { text: string }[] }).content[0] as { text: string }).text;

describe("tool input hardening", () => {
  it("#3 requires a filter and does no I/O without one", async () => {
    const { client, get } = await connect();
    const res = await client.callTool({ name: "sankhya_product_get", arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/^INVALID_INPUT/);
    expect(get).not.toHaveBeenCalled();
  });

  it("rejects more than one filter", async () => {
    const { client, get } = await connect();
    const res = await client.callTool({
      name: "sankhya_product_get",
      arguments: { codProd: 1, reference: "X" },
    });
    expect(res.isError).toBe(true);
    expect(get).not.toHaveBeenCalled();
  });

  it("#2 input cannot choose the service or add expand", async () => {
    const { client, get } = await connect();
    await client.callTool({
      name: "sankhya_product_get",
      arguments: {
        codProd: 7,
        serviceName: "AykoPartnerProfileSP.UpdateEvent",
        expand: ["*"],
        mgeSession: "evil",
      },
    });
    for (const call of get.mock.calls as unknown as [string, Record<string, unknown>][]) {
      expect(call[0]).toBe("product");
      expect(call[1]).toEqual({ codProd: 7 });
    }
  });

  it("all tools are annotated read-only", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(0);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(true);
      expect(t.annotations?.destructiveHint, t.name).toBe(false);
      expect(t.name).toMatch(/^sankhya_[a-z_]+_get$/);
    }
  });

  it("projects fields, drops restricted keys and returns structured content", async () => {
    const { client } = await connect([
      {
        CODPROD: 10,
        DESCRPROD: "Widget\u0000 \n",
        REFERENCIA: "W-1",
        ATIVO: "S",
        SENHA: "x",
        SALARIO: 9,
      },
    ]);
    const res = await client.callTool({ name: "sankhya_product_get", arguments: { codProd: 10 } });
    expect(res.isError).toBeFalsy();
    const sc = res.structuredContent as { items: Record<string, unknown>[]; truncated: boolean };
    expect(sc.items).toEqual([
      { codProd: 10, description: "Widget", reference: "W-1", active: true },
    ]);
    expect(JSON.stringify(res)).not.toMatch(/SENHA|SALARIO/);
  });

  it("returns an empty list (not an error) when nothing matches", async () => {
    const { client } = await connect([]);
    const res = await client.callTool({
      name: "sankhya_product_get",
      arguments: { reference: "NONE" },
    });
    expect(res.isError).toBeFalsy();
    expect((res.structuredContent as { total: number }).total).toBe(0);
  });
});
