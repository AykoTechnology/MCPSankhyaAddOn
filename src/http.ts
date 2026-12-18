import { observeAuthFailure } from "./telemetry/instruments.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { type App, createApp } from "./app.js";
import { createMcpServer } from "./server.js";

const MAX_BODY_BYTES = 64 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function rpcError(res: ServerResponse, status: number, message: string): void {
  json(res, status, { jsonrpc: "2.0", error: { code: -32000, message }, id: null });
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new RangeError("body too large");
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/** DNS-rebinding defence: only loopback or configured Host values, and no browser Origin at all. */
export function isAllowedRequest(
  req: IncomingMessage,
  allowedHosts: readonly string[] = [],
): boolean {
  if (req.headers.origin !== undefined) return false;
  const host = req.headers.host;
  if (!host) return false;
  const name = (
    host.startsWith("[") ? host.slice(1, host.indexOf("]")) : (host.split(":")[0] ?? "")
  ).toLowerCase();
  return LOOPBACK.has(name) || allowedHosts.includes(name);
}

function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header) return undefined;
  const [scheme, value, extra] = header.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !value || extra !== undefined) return undefined;
  return value;
}

export function createHttpServer(app: App): Server {
  let ready = { ok: false, at: 0 };

  async function readiness(): Promise<boolean> {
    if (Date.now() - ready.at < 10_000) return ready.ok;
    try {
      await app.sessions.get();
      ready = { ok: true, at: Date.now() };
    } catch {
      ready = { ok: false, at: Date.now() };
    }
    return ready.ok;
  }

  return createServer((req, res) => {
    void (async () => {
      try {
        if (!isAllowedRequest(req, app.config.allowedHosts)) {
          json(res, 403, { error: "forbidden" });
          return;
        }
        const path = (req.url ?? "").split("?")[0];

        if (path === "/healthz" && req.method === "GET") {
          json(res, 200, { status: "ok" });

          return;
        }
        if (path === "/readyz" && req.method === "GET") {
          const ok = await readiness();
          json(res, ok ? 200 : 503, { status: ok ? "ready" : "not_ready" });
          return;
        }

        if (path === "/mcp") {
          // Stateless: no Mcp-Session-Id, so there is nothing to hijack and no sticky routing.
          if (req.method !== "POST") {
            res.setHeader("allow", "POST");
            rpcError(res, 405, "Method not allowed.");
            return;
          }
          const token = bearerToken(req);
          const principal = token ? await app.auth.authenticate(token) : null;
          if (!principal) {
            observeAuthFailure(token ? "invalid_token" : "missing_token");
            res.setHeader("www-authenticate", 'Bearer realm="mcp-sankhya"');
            rpcError(res, 401, "Authentication required.");
            return;
          }
          // Kill switch (MCP_DISABLED_TOOLS): a tool switched off here is gone for every profile.
          const grants = new Map(
            [...principal.grants].filter(([tool]) => !app.config.disabledTools.includes(tool)),
          );
          if (grants.size === 0) {
            observeAuthFailure("no_profile");
            rpcError(res, 403, "No access profile assigned to this user.");
            return;
          }
          const body = await readBody(req);
          const server = createMcpServer({ ...app.deps, actor: () => principal.userId }, grants);
          const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
          res.on("close", () => {
            void transport.close();
            void server.close();
          });
          await server.connect(transport);
          await transport.handleRequest(req, res, body);
          return;
        }
        json(res, 404, { error: "not_found" });
      } catch (error) {
        if (res.headersSent) return;
        if (error instanceof RangeError) {
          rpcError(res, 413, "Request body too large.");
          return;
        }
        if (error instanceof SyntaxError) {
          rpcError(res, 400, "Invalid JSON.");
          return;
        }
        app.logger.error(
          { err: error instanceof Error ? error.message : "unknown" },
          "request failed",
        );
        rpcError(res, 500, "Internal server error.");
      }
    })();
  });
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("http.ts")) {
  const app = await createApp();
  const server = createHttpServer(app);
  server.listen(app.config.port, app.config.host, () => {
    app.logger.info({ host: app.config.host, port: app.config.port }, "http transport ready");
    if (app.entra && app.config.entra) app.entra.start(app.config.entra.intervalMs);
  });
  const stop = (): void => {
    server.close(() => void app.shutdown().finally(() => process.exit(0)));
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
