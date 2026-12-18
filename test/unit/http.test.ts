import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createHttpServer } from "../../src/http.js";
import { makeAuthApp } from "../helpers.js";

let server: Server | undefined;
let token = "";

async function start(sessionOk = true) {
  const t = await makeAuthApp({ sessionOk });
  const user = await t.userWithToken("alice", [
    { tool: "sankhya_product_get", fields: ["codProd", "description", "reference", "active"] },
  ]);
  token = user.token;
  server = createHttpServer(t.app);
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};
const authed = (): Record<string, string> => ({ ...MCP_HEADERS, authorization: `Bearer ${token}` });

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
    expect((await fetch(`${base}/mcp`, { headers: authed() })).status).toBe(405);
    const big = JSON.stringify({ pad: "x".repeat(70_000) });
    expect(
      (await fetch(`${base}/mcp`, { method: "POST", headers: authed(), body: big })).status,
    ).toBe(413);
    expect(
      (await fetch(`${base}/mcp`, { method: "POST", headers: authed(), body: "{nope" })).status,
    ).toBe(400);
  });

  it("answers tools/list and tools/call statelessly (no session header)", async () => {
    const base = await start();
    const list = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: authed(),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(list.headers.get("mcp-session-id")).toBeNull();
    const listed = (await list.json()) as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((t) => t.name)).toContain("sankhya_product_get");

    const call = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: authed(),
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

  it("serves the glossary and the user's fields over HTTP, and refuses them without a token", async () => {
    const base = await start();
    const rpcBody = (method: string, params?: object) =>
      JSON.stringify({ jsonrpc: "2.0", id: 9, method, params });
    const glossary = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: authed(),
      body: rpcBody("resources/read", { uri: "sankhya://glossary" }),
    });
    const text = (await glossary.json()) as { result: { contents: { text: string }[] } };
    expect(text.result.contents[0]?.text).toContain("Sankhya glossary");
    const fields = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: authed(),
      body: rpcBody("resources/read", { uri: "sankhya://fields/sankhya_product_get" }),
    });
    expect(JSON.stringify(await fields.json())).toContain("Product code");
    const anonymous = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: rpcBody("resources/read", { uri: "sankhya://glossary" }),
    });
    expect(anonymous.status).toBe(401);
  });
});
