import { execFile } from "node:child_process";
import { type Server, createServer } from "node:http";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { openEmbedded } from "../../src/db/db.js";
import { MIGRATIONS, migrate, pendingMigrations } from "../../src/db/migrate.js";
import { testConfig } from "../helpers.js";

const PROBE = resolve(import.meta.dirname, "../../docker/healthcheck.cjs");

function probe(
  args: string[],
  env: Record<string, string> = {},
): Promise<{ code: number; ms: number }> {
  const started = Date.now();
  return new Promise((done) => {
    execFile(
      process.execPath,
      [PROBE, ...args],
      { env: { PATH: process.env["PATH"] ?? "", ...env }, timeout: 10_000 },
      (error) => {
        const code = error ? ((error as { code?: number }).code ?? 1) : 0;
        done({ code: typeof code === "number" ? code : 1, ms: Date.now() - started });
      },
    );
  });
}

const open: Server[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

interface Seen {
  host?: string | undefined;
  path?: string | undefined;
}

async function stub(status: number, seen: Seen = {}): Promise<number> {
  const server = createServer((req, res) => {
    seen.host = req.headers.host;
    seen.path = req.url;
    res.writeHead(status);
    res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  open.push(server);
  return (server.address() as { port: number }).port;
}

describe("container health probe", () => {
  it("passes on 200 and asks for /healthz on the configured port", async () => {
    const seen: Seen = {};
    const port = await stub(200, seen);
    expect((await probe(["MCP_PORT", "8080"], { MCP_PORT: String(port) })).code).toBe(0);
    expect(seen.path).toBe("/healthz");
  });

  it("sends the public host of the UI, which refuses any Host it does not know", async () => {
    const seen: Seen = {};
    const port = await stub(200, seen);
    const r = await probe(["ADMIN_PORT", "8081", "ADMIN_PUBLIC_URL"], {
      ADMIN_PORT: String(port),
      ADMIN_PUBLIC_URL: "https://Admin.Example.com/",
    });
    expect(r.code).toBe(0);
    expect(seen.host).toBe("admin.example.com");
  });

  it("fails on a non-200 answer, on nothing listening and on bad configuration", async () => {
    const port = await stub(503);
    expect((await probe(["MCP_PORT", "8080"], { MCP_PORT: String(port) })).code).toBe(1);
    expect((await probe(["MCP_PORT", "8080"], { MCP_PORT: "1" })).code).toBe(1);
    expect((await probe(["MCP_PORT", "8080"], { MCP_PORT: "0" })).code).toBe(1);
    expect((await probe(["MCP_PORT", "8080"], { MCP_PORT: "not-a-port" })).code).toBe(1);
    const bad = await probe(["ADMIN_PORT", "8081", "ADMIN_PUBLIC_URL"], {
      ADMIN_PORT: String(port),
      ADMIN_PUBLIC_URL: "not a url",
    });
    expect(bad.code).toBe(1);
  });

  it("gives up in a few seconds when the process hangs, instead of blocking the platform", async () => {
    const hang = createServer(() => undefined);
    await new Promise<void>((r) => hang.listen(0, "127.0.0.1", r));
    open.push(hang);
    const port = (hang.address() as { port: number }).port;
    const r = await probe(["MCP_PORT", "8080"], { MCP_PORT: String(port) });
    expect(r.code).toBe(1);
    expect(r.ms).toBeLessThan(8000);
  });
});

describe("pending migrations", () => {
  it("lists everything on an empty database, nothing after migrate, and only the missing one", async () => {
    const db = await openEmbedded();
    try {
      expect(await pendingMigrations(db)).toEqual(MIGRATIONS.map((m) => m.id));
      await migrate(db);
      expect(await pendingMigrations(db)).toEqual([]);
      const last = MIGRATIONS[MIGRATIONS.length - 1]?.id as string;
      await db.query("delete from schema_migrations where id = $1", [last]);
      expect(await pendingMigrations(db)).toEqual([last]);
    } finally {
      await db.close();
    }
  });

  it("changes nothing: checking a fresh database does not create the migrations table", async () => {
    const db = await openEmbedded();
    try {
      await pendingMigrations(db);
      const rows = await db.query<{ ok: boolean }>(
        "select to_regclass('schema_migrations') is not null as ok",
      );
      expect(rows[0]?.ok).toBe(false);
    } finally {
      await db.close();
    }
  });
});

describe("data plane boot", () => {
  it("refuses to start on an unmigrated database when it is not allowed to migrate", async () => {
    const config = testConfig({ MCP_AUTO_MIGRATE: "false" });
    await expect(createApp(config)).rejects.toThrow(/missing migrations/);
  });

  it("migrates by itself when allowed (dev default)", async () => {
    const app = await createApp(testConfig({ MCP_AUTO_MIGRATE: "true" }));
    try {
      expect(await pendingMigrations(app.db)).toEqual([]);
    } finally {
      await app.shutdown();
    }
  });
});
