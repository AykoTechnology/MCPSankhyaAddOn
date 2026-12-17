import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../src/app.js";
import { createHttpServer } from "../../src/http.js";
import type { SankhyaClient } from "../../src/sankhya/client.js";
import { Auditor } from "../../src/telemetry/audit.js";
import { createLogger } from "../../src/telemetry/logger.js";
import { testConfig } from "../helpers.js";

let server: Server | undefined;

async function start(sessionOk = true) {
  const logger = createLogger("silent");
  const app = {
    config: testConfig(),
    logger,
    sessions: { get: () => (sessionOk ? Promise.resolve("s") : Promise.reject(new Error("down"))) },
    deps: {
      client: {
        get: vi.fn(() =>
          Promise.resolve([{ CODPROD: 5, DESCRPROD: "Thing", REFERENCIA: "T", ATIVO: "S" }]),
        ),
      } as unknown as SankhyaClient,
      auditor: new Auditor(logger, "0123456789abcdef0123456789abcdef"),
      actor: () => "t",
    },
  } as unknown as App;
  server = createHttpServer(app);
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

describe("http transport", () => {
  it("serves health and readiness", async () => {
    const base = await start();
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    expect(await (await fetch(`${base}/readyz`)).json()).toEqual({ status: "ready" });
  });

  it("reports not_ready without leaking details", async () => {
    const base = await start(false);
    const res = await fetch(`${base}/readyz`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "not_ready" });
  });

  it("rejects browser origins and foreign Host headers", async () => {
    const base = await start();
    expect(
      (await fetch(`${base}/healthz`, { headers: { origin: "https://evil.example" } })).status,
    ).toBe(403);
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve) => {
      const req = request(`${base}/healthz`, { headers: { host: "evil.example" } }, (res) =>
        resolve(res.statusCode ?? 0),
      );
      req.end();
    });
    expect(status).toBe(403);
  });

  it("only accepts POST on /mcp and caps the body", async () => {
    const base = await start();
    expect((await fetch(`${base}/mcp`)).status).toBe(405);
    const big = JSON.stringify({ pad: "x".repeat(70_000) });
    expect(
      (await fetch(`${base}/mcp`, { method: "POST", headers: MCP_HEADERS, body: big })).status,
    ).toBe(413);
    expect(
      (await fetch(`${base}/mcp`, { method: "POST", headers: MCP_HEADERS, body: "{nope" })).status,
    ).toBe(400);
  });

  it("answers tools/list and tools/call statelessly (no session header)", async () => {
    const base = await start();
    const list = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(list.headers.get("mcp-session-id")).toBeNull();
    const listed = (await list.json()) as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((t) => t.name)).toContain("sankhya_product_get");

    const call = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "sankhya_product_get", arguments: { codProd: 5 } },
      }),
    });
    const called = (await call.json()) as {
      result: { structuredContent: { items: { codProd: number }[] } };
    };
    expect(called.result.structuredContent.items[0]?.codProd).toBe(5);
  });
});
