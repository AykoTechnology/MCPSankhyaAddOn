import { describe, expect, it } from "vitest";
import { applyMask, mergeGrants } from "../../src/policy/grants.js";

const catalog = new Map([["sankhya_partner_get", ["codParc", "name", "cpf", "email"]]]);
const row = (over: Record<string, unknown>) => ({
  tool_name: "sankhya_partner_get",
  fields: ["codParc"],
  masks: {},
  max_records: null,
  ...over,
});

describe("mergeGrants", () => {
  it("denies by default", () => {
    expect(mergeGrants([], catalog).size).toBe(0);
  });

  it("drops tools and fields the code does not declare", () => {
    const grants = mergeGrants(
      [
        row({ fields: ["codParc", "SENHA", "salario"] }),
        row({ tool_name: "sankhya_nope", fields: ["x"] }),
      ],
      catalog,
    );
    expect([...(grants.get("sankhya_partner_get")?.fields ?? [])]).toEqual(["codParc"]);
    expect(grants.has("sankhya_nope")).toBe(false);
  });

  it("unions fields, takes the smallest limit and the strictest mask", () => {
    const grants = mergeGrants(
      [
        row({ fields: ["codParc", "cpf"], max_records: 20, masks: { cpf: "last4" } }),
        row({ fields: ["name", "cpf"], max_records: 5, masks: { cpf: "redact" } }),
        row({ fields: ["cpf"], max_records: null, masks: {} }),
      ],
      catalog,
    );
    const g = grants.get("sankhya_partner_get");
    expect([...(g?.fields ?? [])].sort()).toEqual(["codParc", "cpf", "name"]);
    expect(g?.maxRecords).toBe(5);
    expect(g?.masks).toEqual({ cpf: "redact" });
  });

  it("ignores malformed rows instead of widening access", () => {
    const grants = mergeGrants(
      [row({ fields: "all" }), row({ masks: { cpf: "nothing" }, fields: [] })],
      catalog,
    );
    expect(grants.size).toBe(0);
  });
});

describe("applyMask", () => {
  it("keeps the last four characters or removes the value", () => {
    expect(applyMask("last4", "12345678901")).toBe("*******8901");
    expect(applyMask("last4", "123")).toBe("****");
    expect(applyMask("redact", "secret")).toBeNull();
    expect(applyMask("last4", null)).toBeNull();
  });
});
