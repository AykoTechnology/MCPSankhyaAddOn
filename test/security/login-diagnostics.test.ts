import { Writable } from "node:stream";
import { MockAgent } from "undici";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { decodeStatusMessage } from "../../src/sankhya/envelope.js";
import { SankhyaAuthenticator } from "../../src/sankhya/login.js";
import { testConfig } from "../helpers.js";

describe("decodeStatusMessage", () => {
  it("decodes a base64 message and leaves plain text alone", () => {
    const b64 = Buffer.from("Usuário ou senha inválidos", "utf8").toString("base64");
    expect(decodeStatusMessage(b64)).toBe("Usuário ou senha inválidos");
    expect(decodeStatusMessage("Sessão expirada")).toBe("Sessão expirada");
    expect(decodeStatusMessage("Unauthorized")).toBe("Unauthorized");
    expect(decodeStatusMessage("")).toBe("");
  });
});

describe("login failure diagnostics", () => {
  let agent: MockAgent;
  afterEach(() => agent.close());

  it("logs the ERP's reason, never the configured user or password", async () => {
    const config = testConfig(); // user MCP_READ, password super-secret-password
    agent = new MockAgent();
    agent.disableNetConnect();
    const message = `Login MCP_READ refused with super-secret-password`;
    agent
      .get(config.sankhya.baseUrl.origin)
      .intercept({ path: /\/mge\/service\.sbr/, method: "POST" })
      .reply(200, {
        status: "0",
        statusMessage: Buffer.from(message, "utf8").toString("base64"),
      });

    let out = "";
    const logger = pino(
      new Writable({
        write(chunk: Buffer, _enc, cb) {
          out += chunk.toString();
          cb();
        },
      }),
    );
    await expect(new SankhyaAuthenticator(config, agent, logger).login()).rejects.toMatchObject({
      code: "ERP_REJECTED",
    });

    expect(out).toContain("sankhya login failed");
    expect(out).toContain("refused");
    expect(out).not.toContain("super-secret-password");
    expect(out).not.toContain("MCP_READ");
    expect(out).toContain("[REDACTED]");
  });
});
