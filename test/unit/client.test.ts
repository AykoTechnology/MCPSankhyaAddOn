import { MockAgent } from "undici";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SankhyaClient } from "../../src/sankhya/client.js";
import { ToolError } from "../../src/sankhya/errors.js";
import { SankhyaAuthenticator } from "../../src/sankhya/login.js";
import { SessionManager } from "../../src/sankhya/session-manager.js";
import { testConfig } from "../helpers.js";

const ORIGIN = "https://erp.test";
const login = (id: string) => ({ status: "1", responseBody: { jsessionid: { $: id } } });
const ok = (rows: unknown[]) => ({ status: "1", responseBody: { body: rows } });

let agent: MockAgent;
let client: SankhyaClient;

beforeEach(() => {
  agent = new MockAgent();
  agent.disableNetConnect();
  const config = testConfig();
  const sessions = new SessionManager(
    new SankhyaAuthenticator(config, agent),
    config.sankhya.sessionMaxAgeMs,
  );
  client = new SankhyaClient(config, sessions, agent);
});
afterEach(() => agent.close());

const pool = () => agent.get(ORIGIN);

describe("SankhyaClient", () => {
  it("logs in, sends api key + envelope to the add-on path and returns records", async () => {
    pool()
      .intercept({
        path: "/mge/service.sbr",
        method: "POST",
        query: { serviceName: "MobileLoginSP.login", outputType: "json" },
      })
      .reply(200, login("SESS1"));
    let seen: { headers: unknown; body: unknown } | undefined;
    pool()
      .intercept({
        path: "/aykoconnect/service.sbr",
        method: "POST",
        query: {
          serviceName: "AykoProductRegistrationSP.Get",
          outputType: "json",
          mgeSession: "SESS1",
        },
      })
      .reply(200, (opts) => {
        seen = { headers: opts.headers, body: JSON.parse(opts.body as string) };
        return ok([{ CODPROD: 1 }]);
      });

    expect(await client.get("product", { codProd: 1 })).toEqual([{ CODPROD: 1 }]);
    expect(seen?.body).toEqual({ requestBody: { request: { codProd: 1 } } });
    expect((seen?.headers as Record<string, string>)["x-api-key"]).toBe("test-api-key-123");
  });

  it("re-logins once when the add-on says the session is invalid, then succeeds", async () => {
    pool()
      .intercept({
        path: "/mge/service.sbr",
        method: "POST",
        query: { serviceName: "MobileLoginSP.login", outputType: "json" },
      })
      .reply(200, login("OLD"));
    pool()
      .intercept({
        path: "/aykoconnect/service.sbr",
        method: "POST",
        query: {
          serviceName: "AykoProductRegistrationSP.Get",
          outputType: "json",
          mgeSession: "OLD",
        },
      })
      .reply(200, { codigo: "NAO_AUTORIZADO", mensagem: "x" });
    pool()
      .intercept({
        path: "/mge/service.sbr",
        method: "POST",
        query: { serviceName: "MobileLoginSP.login", outputType: "json" },
      })
      .reply(200, login("NEW"));
    pool()
      .intercept({
        path: "/aykoconnect/service.sbr",
        method: "POST",
        query: {
          serviceName: "AykoProductRegistrationSP.Get",
          outputType: "json",
          mgeSession: "NEW",
        },
      })
      .reply(200, ok([]));
    expect(await client.get("product", { codProd: 1 })).toEqual([]);
  });

  it("gives up with ERP_UNAVAILABLE when the session expires twice", async () => {
    for (const id of ["A", "B"]) {
      pool()
        .intercept({
          path: "/mge/service.sbr",
          method: "POST",
          query: { serviceName: "MobileLoginSP.login", outputType: "json" },
        })
        .reply(200, login(id));
      pool()
        .intercept({
          path: "/aykoconnect/service.sbr",
          method: "POST",
          query: {
            serviceName: "AykoProductRegistrationSP.Get",
            outputType: "json",
            mgeSession: id,
          },
        })
        .reply(401, {});
    }
    await expect(client.get("product", { codProd: 1 })).rejects.toMatchObject({
      code: "ERP_UNAVAILABLE",
    });
  });

  it("retries a transient 5xx once, then succeeds", async () => {
    pool()
      .intercept({
        path: "/mge/service.sbr",
        method: "POST",
        query: { serviceName: "MobileLoginSP.login", outputType: "json" },
      })
      .reply(200, login("S"))
      .persist();
    const get = {
      path: "/aykoconnect/service.sbr",
      method: "POST",
      query: { serviceName: "AykoProductRegistrationSP.Get", outputType: "json", mgeSession: "S" },
    } as const;
    pool().intercept(get).reply(503, "down");
    pool()
      .intercept(get)
      .reply(200, ok([{ CODPROD: 2 }]));
    expect(await client.get("product", { codProd: 2 })).toEqual([{ CODPROD: 2 }]);
  });

  it("maps business rejections to ERP_REJECTED without leaking upstream text", async () => {
    pool()
      .intercept({
        path: "/mge/service.sbr",
        method: "POST",
        query: { serviceName: "MobileLoginSP.login", outputType: "json" },
      })
      .reply(200, login("S"));
    pool()
      .intercept({
        path: "/aykoconnect/service.sbr",
        method: "POST",
        query: {
          serviceName: "AykoProductRegistrationSP.Get",
          outputType: "json",
          mgeSession: "S",
        },
      })
      .reply(200, { codigo: "REGRA_DE_NEGOCIO", mensagem: "ORA-00942 table TGFPRO secret detail" });
    const error = await client.get("product", { codProd: 1 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ToolError);
    expect((error as ToolError).code).toBe("ERP_REJECTED");
    expect((error as ToolError).message).not.toMatch(/ORA-|TGFPRO/);
  });

  it("fails fast with ERP_UNAVAILABLE when login returns no session", async () => {
    pool()
      .intercept({
        path: "/mge/service.sbr",
        method: "POST",
        query: { serviceName: "MobileLoginSP.login", outputType: "json" },
      })
      .reply(200, { status: "1", responseBody: {} });
    await expect(client.get("product", { codProd: 1 })).rejects.toMatchObject({
      code: "ERP_UNAVAILABLE",
    });
  });
});
