"use strict";
// Container health probe, run by HEALTHCHECK inside a distroless image (no shell, no curl).
// usage: node healthcheck.cjs <PORT_ENV_VAR> <DEFAULT_PORT> [PUBLIC_URL_ENV_VAR]
// It asks the local process for /healthz. The UI refuses any Host it does not know (DNS-rebinding
// defence), so when a public URL variable is given its host is sent as the Host header.
const http = require("node:http");

const [portVar, defaultPort, urlVar] = process.argv.slice(2);
const port = Number(process.env[portVar ?? ""] ?? defaultPort);
let hostHeader;
if (urlVar && process.env[urlVar]) {
  try {
    hostHeader = new URL(process.env[urlVar]).host;
  } catch {
    process.exit(1);
  }
}
if (!Number.isInteger(port) || port < 1 || port > 65535) process.exit(1);

const req = http.get(
  {
    host: "127.0.0.1",
    port,
    path: "/healthz",
    timeout: 3000,
    headers: hostHeader ? { host: hostHeader } : {},
  },
  (res) => {
    res.resume();
    process.exit(res.statusCode === 200 ? 0 : 1);
  },
);
req.on("timeout", () => {
  req.destroy();
  process.exit(1);
});
req.on("error", () => process.exit(1));
