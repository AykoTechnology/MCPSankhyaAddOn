import { MockAgent } from "undici";
import { describe, expect, it } from "vitest";
import { decodeBody, postJson } from "../../src/sankhya/http.js";

const latin1 = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, "latin1"));

describe("decodeBody", () => {
  it("decodes UTF-8 by default", () => {
    expect(decodeBody(new TextEncoder().encode("Descrição"), "application/json")).toBe("Descrição");
  });

  it("honours a declared ISO-8859-1 charset", () => {
    expect(decodeBody(latin1("Descrição"), "application/json;charset=ISO-8859-1")).toBe(
      "Descrição",
    );
  });

  it("falls back to Windows-1252 when undeclared bytes are not valid UTF-8", () => {
    expect(decodeBody(latin1("Descrição"), "application/json")).toBe("Descrição");
    expect(decodeBody(latin1("Descrição"), undefined)).toBe("Descrição");
  });

  it("ignores an unknown charset label", () => {
    expect(decodeBody(latin1("ação"), "application/json; charset=nope-9")).toBe("ação");
  });
});

describe("postJson with a latin-1 upstream", () => {
  it("keeps accents intact end to end", async () => {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const body = JSON.stringify({
      status: "1",
      responseBody: { body: [{ DESCRPROD: "Licença de operação" }] },
    });
    agent
      .get("https://erp.test")
      .intercept({ path: "/x", method: "POST" })
      .reply(200, Buffer.from(body, "latin1"), {
        headers: { "content-type": "application/json" },
      });
    const out = await postJson({
      url: new URL("https://erp.test/x"),
      headers: {},
      body: {},
      dispatcher: agent,
      timeoutMs: 1000,
    });
    expect(JSON.stringify(out)).toContain("Licença de operação");
    await agent.close();
  });
});
