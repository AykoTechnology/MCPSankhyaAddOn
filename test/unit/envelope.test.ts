import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { assertBrokerSuccess, extractRecords } from "../../src/sankhya/envelope.js";
import { SessionExpiredError, ToolError } from "../../src/sankhya/errors.js";

const fx = JSON.parse(
  readFileSync(new URL("../fixtures/add-on-errors.json", import.meta.url), "utf8"),
) as Record<string, Record<string, unknown>>;

describe("envelope contract (add-on published examples)", () => {
  it("accepts the 200 example and extracts records", () => {
    const payload = assertBrokerSuccess(200, fx["200"]);
    expect(extractRecords(payload)).toEqual([
      { CODPROD: 1001, DESCRPROD: "Licença fictícia", REFERENCIA: "PRODUTO-EXEMPLO-001" },
    ]);
  });

  it("treats 401 / NAO_AUTORIZADO as an expired or invalid session (single re-login)", () => {
    expect(() => assertBrokerSuccess(401, fx["401"])).toThrow(SessionExpiredError);
    expect(() => assertBrokerSuccess(200, fx["401"])).toThrow(SessionExpiredError);
  });

  it.each([400, 403, 422])("maps HTTP %i to ERP_REJECTED without upstream text", (status) => {
    try {
      assertBrokerSuccess(status, fx[String(status)]);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ToolError);
      expect((e as ToolError).code).toBe("ERP_REJECTED");
      expect((e as ToolError).message).not.toMatch(/requisição|escopo|registro/i);
    }
  });
});
