import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockAgent } from "undici";
import { describe, expect, it, vi } from "vitest";
import { ResultCache, cacheKey } from "../../src/guards/cache.js";
import { UsageLimiter } from "../../src/guards/limits.js";
import type { Grants } from "../../src/policy/grants.js";
import { SankhyaClient } from "../../src/sankhya/client.js";
import { ToolError } from "../../src/sankhya/errors.js";
import type { SessionManager } from "../../src/sankhya/session-manager.js";
import { createMcpServer } from "../../src/server.js";
import { Auditor } from "../../src/telemetry/audit.js";
import { createLogger } from "../../src/telemetry/logger.js";
import { fullGrants } from "../../src/tools/catalog.js";
import { testConfig, testGuards } from "../helpers.js";

const catching = async (fn: () => unknown): Promise<ToolError | undefined> => {
  try {
    await fn();
  } catch (e) {
    return e instanceof ToolError ? e : undefined;
  }
  return undefined;
};

describe("UsageLimiter", () => {
  it("allows a burst up to the per-minute budget, then asks to retry later", () => {
    let now = 0;
    const l = new UsageLimiter({ perMinute: 3, maxConcurrent: 4, dailyCalls: 100, now: () => now });
    for (let i = 0; i < 3; i++) l.admit("u1");
    let err: unknown;
    try {
      l.admit("u1");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("RATE_LIMITED");
    expect((err as ToolError).message).toMatch(/Retry in \d+ seconds/);
    now += 21_000; // 3/min = one token every 20 s
    expect(() => l.admit("u1")).not.toThrow();
  });

  it("limits each user separately", () => {
    const l = new UsageLimiter({ perMinute: 1, maxConcurrent: 4, dailyCalls: 100 });
    l.admit("a");
    expect(() => l.admit("a")).toThrow();
    expect(() => l.admit("b")).not.toThrow();
  });

  it("enforces the daily budget and resets it on the next UTC day", () => {
    let now = Date.parse("2026-12-18T10:00:00Z");
    const l = new UsageLimiter({
      perMinute: 1000,
      maxConcurrent: 4,
      dailyCalls: 2,
      now: () => now,
    });
    l.admit("a");
    l.admit("a");
    expect(() => l.admit("a")).toThrow(/Daily query budget/);
    now = Date.parse("2026-12-19T00:00:01Z");
    expect(() => l.admit("a")).not.toThrow();
  });

  it("caps concurrent calls per user and always releases the slot", async () => {
    const l = new UsageLimiter({ perMinute: 1000, maxConcurrent: 2, dailyCalls: 100 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = l.withSlot("a", () => gate);
    const second = l.withSlot("a", () => gate);
    expect((await catching(() => l.withSlot("a", () => Promise.resolve(1))))?.code).toBe(
      "RATE_LIMITED",
    );
    await expect(l.withSlot("b", () => Promise.resolve("ok"))).resolves.toBe("ok");
    release();
    await Promise.all([first, second]);
    await expect(l.withSlot("a", () => Promise.resolve("again"))).resolves.toBe("again");
    await expect(l.withSlot("a", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(l.withSlot("a", () => Promise.resolve("freed"))).resolves.toBe("freed");
  });
});

describe("ResultCache", () => {
  it("serves repeats until the TTL expires", async () => {
    let now = 0;
    const c = new ResultCache({ maxEntries: 10, now: () => now });
    const load = vi.fn(() => Promise.resolve({ n: 1 }));
    await c.getOrLoad("k", 1000, load);
    await c.getOrLoad("k", 1000, load);
    expect(load).toHaveBeenCalledTimes(1);
    now = 1001;
    await c.getOrLoad("k", 1000, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("single-flight: concurrent identical loads share one call", async () => {
    const c = new ResultCache({ maxEntries: 10 });
    const load = vi.fn(() => new Promise<number>((r) => setTimeout(() => r(7), 10)));
    const all = await Promise.all([1, 2, 3, 4].map(() => c.getOrLoad("k", 1000, load)));
    expect(all).toEqual([7, 7, 7, 7]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("never caches failures", async () => {
    const c = new ResultCache({ maxEntries: 10 });
    const load = vi.fn().mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce("ok");
    await expect(c.getOrLoad("k", 1000, load)).rejects.toThrow("down");
    await expect(c.getOrLoad("k", 1000, load)).resolves.toBe("ok");
  });

  it("evicts the oldest entry beyond maxEntries and honours ttl 0", async () => {
    const c = new ResultCache({ maxEntries: 2 });
    for (const k of ["a", "b", "c"]) await c.getOrLoad(k, 1000, () => Promise.resolve(k));
    expect(c.size).toBe(2);
    const load = vi.fn(() => Promise.resolve(1));
    await c.getOrLoad("x", 0, load);
    await c.getOrLoad("x", 0, load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("builds the same key regardless of argument order", () => {
    expect(cacheKey("t", { a: 1, b: 2 })).toBe(cacheKey("t", { b: 2, a: 1 }));
    expect(cacheKey("t", { a: 1 })).not.toBe(cacheKey("t", { a: 2 }));
  });
});

const ROW = { CODPROD: 5, DESCRPROD: "Thing", REFERENCIA: "T-1", ATIVO: "S" };

async function connect(options: { grants?: Grants; limits?: UsageLimiter; actor?: string } = {}) {
  const get = vi.fn(() => Promise.resolve([ROW]));
  const guards = testGuards();
  const deps = {
    client: { get } as unknown as SankhyaClient,
    auditor: new Auditor(createLogger("silent"), "0123456789abcdef0123456789abcdef"),
    actor: () => options.actor ?? "user-1",
    ...guards,
    ...(options.limits ? { limits: options.limits } : {}),
  };
  const server = createMcpServer(deps, options.grants ?? fullGrants());
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { get, client, deps };
}

const call = (c: Client, args: Record<string, unknown> = { codProd: 5 }) =>
  c.callTool({ name: "sankhya_product_get", arguments: args });
const text = (r: unknown) =>
  ((r as { content: { text: string }[] }).content[0] as { text: string }).text;

describe("guards inside the tool pipeline", () => {
  it("repeat queries hit the cache: one ERP call for many identical requests", async () => {
    const { client, get } = await connect();
    for (let i = 0; i < 5; i++) expect((await call(client)).isError).toBeFalsy();
    expect(get).toHaveBeenCalledTimes(1);
    await call(client, { codProd: 6 });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("a cached result is restricted per user: a narrow profile never sees a wider one's fields", async () => {
    const { client: wide, deps } = await connect();
    const first = await call(wide);
    expect(JSON.stringify(first)).toContain("T-1");

    // Same cache, different user with a narrower grant.
    const narrow: Grants = new Map([
      ["sankhya_product_get", { fields: new Set(["codProd"]), maxRecords: undefined, masks: {} }],
    ]);
    const server = createMcpServer({ ...deps, actor: () => "user-2" }, narrow);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const second = await call(client);
    expect((deps.client.get as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1); // served from cache
    expect(JSON.stringify(second)).not.toContain("T-1");
    expect(JSON.stringify(second)).not.toContain("Thing");
  });

  it("rate limit applies to cache hits too and is reported as RATE_LIMITED", async () => {
    const limits = new UsageLimiter({ perMinute: 2, maxConcurrent: 4, dailyCalls: 100 });
    const { client, get } = await connect({ limits });
    await call(client);
    await call(client);
    const third = await call(client);
    expect(third.isError).toBe(true);
    expect(text(third)).toMatch(/^RATE_LIMITED: Too many requests\. Retry in \d+ seconds/);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("a rejected call does not reach the ERP", async () => {
    const limits = new UsageLimiter({ perMinute: 1, maxConcurrent: 4, dailyCalls: 100 });
    const { client, get } = await connect({ limits });
    await call(client, { codProd: 1 });
    const blocked = await call(client, { codProd: 2 });
    expect(blocked.isError).toBe(true);
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("circuit breaker", () => {
  function build(failures = 3) {
    const agent = new MockAgent();
    agent.disableNetConnect();
    const config = testConfig({
      SANKHYA_BREAKER_FAILURES: String(failures),
      SANKHYA_BREAKER_RESET_MS: "60000",
    });
    const sessions = {
      get: () => Promise.resolve("S1"),
      invalidate: vi.fn(),
    } as unknown as SessionManager;
    const client = new SankhyaClient(config, sessions, agent);
    const pool = agent.get("https://erp.test");
    return { client, pool };
  }

  it("opens after consecutive infrastructure failures and fails fast without calling the ERP", async () => {
    const { client, pool } = build(3);
    pool
      .intercept({ path: /aykoconnect/, method: "POST" })
      .reply(503, "down")
      .persist();
    for (let i = 0; i < 3; i++) {
      expect((await catching(() => client.get("product", { codProd: i + 1 })))?.code).toBe(
        "ERP_UNAVAILABLE",
      );
    }
    expect(client.circuitState).toBe("open");
    const fast = await catching(() => client.get("product", { codProd: 9 }));
    expect(fast?.code).toBe("ERP_UNAVAILABLE");
    expect(fast?.message).toMatch(/temporarily unavailable/);
  });

  it("business rejections never open the circuit", async () => {
    const { client, pool } = build(2);
    pool
      .intercept({ path: /aykoconnect/, method: "POST" })
      .reply(422, JSON.stringify({ codigo: "REGRA_DE_NEGOCIO", mensagem: "x" }))
      .persist();
    for (let i = 0; i < 5; i++) {
      expect((await catching(() => client.get("product", { codProd: i + 1 })))?.code).toBe(
        "ERP_REJECTED",
      );
    }
    expect(client.circuitState).toBe("closed");
  });
});
